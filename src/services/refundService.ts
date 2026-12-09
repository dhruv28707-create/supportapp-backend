import { db } from '../config/firebaseAdmin';
import { DEFAULT_PLAN } from '../constants';
import { RefundQuote, computeRefundQuote } from '../config/refundPolicy';
import { razorpay } from './razorpayClient';
import {
  PAYMENTS_COLLECTION,
  SUBSCRIPTIONS_COLLECTION,
  readPersonaList,
  trialEmailGuardKey,
} from './subscriptionService';

/**
 * Server-only ledger of full (100%) refunds per user, so the lifetime cap
 * cannot be dodged. Docs are keyed by uid AND by hashed email, exactly like
 * the trial guard, and are deliberately NOT removed by account deletion: a
 * user who deletes the account and signs up again with the same email keeps
 * their count. Firestore rules deny all client access (default deny).
 */
export const REFUND_GUARDS_COLLECTION = 'refundGuards';

export type RefundErrorCode =
  | 'order_not_found'
  | 'not_refundable'
  | 'already_refunded'
  | 'refund_in_progress'
  | 'window_closed'
  | 'payment_reference_missing'
  | 'refund_failed';

export class RefundError extends Error {
  constructor(
    public readonly code: RefundErrorCode,
    message: string,
    public readonly status: number
  ) {
    super(message);
    this.name = 'RefundError';
  }
}

type Rec = Record<string, unknown>;

function toEpochMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'object' && typeof (value as { toDate?: unknown }).toDate === 'function') {
    const date = (value as { toDate: () => Date }).toDate();
    return date instanceof Date ? date.getTime() : null;
  }
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? null : parsed;
}

function asRecord(value: unknown): Rec {
  return typeof value === 'object' && value !== null ? (value as Rec) : {};
}

function guardRefs(uid: string, email?: string | null) {
  const col = db.collection(REFUND_GUARDS_COLLECTION);
  const refs = [col.doc(`uid_${uid}`)];
  if (email) refs.push(col.doc(trialEmailGuardKey(email)));
  return refs;
}

function countOf(snap: { exists: boolean; data(): Rec | undefined }): number {
  if (!snap.exists) return 0;
  const raw = snap.data()?.fullRefunds;
  return typeof raw === 'number' && raw > 0 ? Math.floor(raw) : 0;
}

/** How many full refunds this user (by uid or email) has already received. */
export async function getFullRefundsUsed(uid: string, email?: string | null): Promise<number> {
  const snaps = await Promise.all(guardRefs(uid, email).map((ref) => ref.get()));
  return Math.max(0, ...snaps.map(countOf));
}

/** A paid order that has not been refunded and still has its access in place. */
function isOpenForRefund(record: Rec): boolean {
  const refund = asRecord(record.refund);
  return record.status === 'paid' && record.accessRevoked !== true && !refund.state;
}

export interface RefundableOrder {
  orderId: string;
  personas: string[];
  plan: string | null;
  period: string | null;
  paidAmountPaise: number;
  refundPercent: number;
  refundLabel: string;
  refundAmountPaise: number;
  paidAt: string;
  tierEndsAt: string;
  windowEndsAt: string;
  fullRefundLimitReached: boolean;
}

function toRefundableOrder(orderId: string, record: Rec, quote: RefundQuote, paidAt: number): RefundableOrder {
  return {
    orderId,
    personas: readPersonaList(record.personas),
    plan: typeof record.plan === 'string' ? record.plan : null,
    period: typeof record.period === 'string' ? record.period : null,
    paidAmountPaise: Number(record.amount),
    refundPercent: quote.percent,
    refundLabel: quote.label,
    refundAmountPaise: quote.amountPaise,
    paidAt: new Date(paidAt).toISOString(),
    tierEndsAt: new Date(quote.tierEndsAt).toISOString(),
    windowEndsAt: new Date(quote.windowEndsAt).toISOString(),
    fullRefundLimitReached: quote.fullRefundLimitReached,
  };
}

/**
 * Orders the user can still get a refund for right now: paid, not refunded,
 * and inside the 24-hour window. An empty list means the app hides the button.
 */
export async function listRefundableOrders(
  uid: string,
  email?: string | null,
  now: number = Date.now()
): Promise<{ orders: RefundableOrder[]; fullRefundsUsed: number }> {
  const [paid, fullRefundsUsed] = await Promise.all([
    db.collection(PAYMENTS_COLLECTION).where('uid', '==', uid).where('status', '==', 'paid').get(),
    getFullRefundsUsed(uid, email),
  ]);

  const orders: RefundableOrder[] = [];
  for (const doc of paid.docs) {
    const record = (doc.data() || {});
    if (!isOpenForRefund(record)) continue;
    const paidAt = toEpochMs(record.paidAt);
    const amount = typeof record.amount === 'number' ? record.amount : 0;
    if (paidAt === null) continue;
    const quote = computeRefundQuote(paidAt, amount, fullRefundsUsed, now);
    if (quote) orders.push(toRefundableOrder(doc.id, record, quote, paidAt));
  }
  orders.sort((a, b) => Date.parse(b.paidAt) - Date.parse(a.paidAt));
  return { orders: orders.slice(0, 20), fullRefundsUsed };
}

export interface RefundInfo {
  source: 'app' | 'dashboard';
  razorpayRefundId?: string | null;
  amountPaise?: number;
  percent?: number;
  label?: string;
}

/**
 * Ends access to what one order bought and marks the order refunded.
 * Idempotent: the app flow, the Razorpay webhook and a dashboard refund can
 * all call it for the same order, in any order, and the result is the same.
 *
 *  - per-persona order: only that order's personas are removed; if none are
 *    left the account drops to the free plan.
 *  - legacy plan-wide order: the account drops to the free plan when that
 *    order is the one currently granting the plan.
 *
 * Returns true when access was changed by this call.
 */
export async function revokeOrderAccess(
  uid: string,
  orderId: string,
  info: RefundInfo,
  now: number = Date.now()
): Promise<boolean> {
  const payRef = db.collection(PAYMENTS_COLLECTION).doc(orderId);
  const subRef = db.collection(SUBSCRIPTIONS_COLLECTION).doc(uid);

  return db.runTransaction(async (tx) => {
    const paySnap = await tx.get(payRef);
    const subSnap = await tx.get(subRef);
    if (!paySnap.exists) return false;

    const record = (paySnap.data() || {});
    if (record.uid !== uid) {
      throw new Error(`Order ${orderId} belongs to a different uid; refusing to revoke`);
    }
    const existing = asRecord(record.refund);

    if (record.accessRevoked === true) {
      // Already done. Keep the Razorpay refund id if only this caller knows it.
      if (info.razorpayRefundId && !existing.razorpayRefundId) {
        tx.set(payRef, { refund: { ...existing, razorpayRefundId: info.razorpayRefundId } }, { merge: true });
      }
      return false;
    }

    const bought = readPersonaList(record.personas);
    const sub = (subSnap.exists ? subSnap.data() || {} : {});

    if (subSnap.exists && sub.plan !== DEFAULT_PLAN) {
      let downgrade: boolean;
      let remaining: string[] = [];
      if (bought.length > 0) {
        remaining = readPersonaList(sub.personas).filter((p) => !bought.includes(p));
        downgrade = remaining.length === 0;
      } else {
        downgrade = sub.lastOrderId === orderId;
      }

      if (downgrade) {
        tx.set(
          subRef,
          {
            plan: DEFAULT_PLAN,
            status: 'cancelled',
            expiresAt: null,
            cancelledAt: new Date(now),
            updatedAt: now,
            personas: [],
            period: null,
            refillStartedAt: null,
            isTrial: false,
            trialEndsAt: null,
          },
          { merge: true }
        );
      } else if (bought.length > 0) {
        tx.set(subRef, { personas: remaining, updatedAt: now }, { merge: true });
      }
    }

    const details: Rec = {};
    for (const [key, value] of Object.entries(info)) {
      if (value !== undefined && key !== 'source') details[key] = value;
    }
    tx.set(
      payRef,
      {
        accessRevoked: true,
        refundedAt: new Date(now),
        refund: {
          ...existing,
          ...details,
          source: typeof existing.source === 'string' ? existing.source : info.source,
          state: 'refunded',
          revokedAt: now,
        },
      },
      { merge: true }
    );
    return true;
  });
}

/** Razorpay's way of saying the payment has no refundable amount left. */
function looksAlreadyRefunded(error: unknown): boolean {
  const description = (error as { error?: { description?: unknown } })?.error?.description;
  return (
    typeof description === 'string' &&
    /refund/i.test(description) &&
    /(already|fully|full amount|exceed)/i.test(description)
  );
}

export interface RefundResult {
  orderId: string;
  percent: number;
  label: string;
  refundedAmountPaise: number;
  paidAmountPaise: number;
  personas: string[];
  accessRevoked: boolean;
}

/**
 * Refunds one purchase according to the policy, then ends access to what it
 * bought. The order is reserved (state 'processing') in a transaction first,
 * so two taps or two devices can never refund the same order twice.
 */
export async function requestRefund(
  uid: string,
  email: string | null | undefined,
  orderId: string,
  now: number = Date.now()
): Promise<RefundResult> {
  const payRef = db.collection(PAYMENTS_COLLECTION).doc(orderId);
  const refs = guardRefs(uid, email);

  const reservation = await db.runTransaction(async (tx) => {
    const paySnap = await tx.get(payRef);
    const guardSnaps = await Promise.all(refs.map((ref) => tx.get(ref)));

    // Same answer for "no such order" and "someone else's order".
    if (!paySnap.exists || paySnap.data()?.uid !== uid) {
      throw new RefundError('order_not_found', 'Purchase not found', 404);
    }
    const record = (paySnap.data() || {});
    const refund = asRecord(record.refund);

    if (refund.state === 'processing') {
      throw new RefundError('refund_in_progress', 'This refund is already being processed', 409);
    }
    if (record.accessRevoked === true || refund.state === 'refunded') {
      throw new RefundError('already_refunded', 'This purchase has already been refunded', 409);
    }
    if (record.status !== 'paid') {
      throw new RefundError('not_refundable', 'This purchase is not eligible for a refund', 409);
    }

    const counts = guardSnaps.map(countOf);
    const used = Math.max(0, ...counts);
    const paidAt = toEpochMs(record.paidAt);
    const amount = typeof record.amount === 'number' ? record.amount : 0;
    const quote = paidAt === null ? null : computeRefundQuote(paidAt, amount, used, now);
    if (!quote) {
      throw new RefundError('window_closed', 'The 24-hour refund window for this purchase has closed', 409);
    }

    const paymentId =
      typeof record.razorpay_payment_id === 'string' && record.razorpay_payment_id
        ? record.razorpay_payment_id
        : null;
    if (!paymentId) {
      throw new RefundError(
        'payment_reference_missing',
        'This purchase cannot be refunded automatically. Please contact support.',
        409
      );
    }

    tx.set(
      payRef,
      {
        refund: {
          state: 'processing',
          source: 'app',
          percent: quote.percent,
          label: quote.label,
          amountPaise: quote.amountPaise,
          requestedAt: now,
        },
      },
      { merge: true }
    );
    // The full-refund cap is counted up front and handed back if Razorpay
    // refuses, so concurrent requests cannot slip past it.
    if (quote.percent === 100) {
      refs.forEach((ref, i) => tx.set(ref, { fullRefunds: counts[i] + 1, uid, updatedAt: now }, { merge: true }));
    }

    return { quote, paymentId, counts, record };
  });

  const { quote, paymentId, counts, record } = reservation;
  let razorpayRefundId: string | null = null;

  try {
    const refund = await razorpay.payments.refund(paymentId, {
      amount: quote.amountPaise,
      speed: 'normal',
      notes: { orderId, uid, policy: quote.label },
    });
    razorpayRefundId = typeof refund?.id === 'string' ? refund.id : null;
  } catch (error) {
    if (!looksAlreadyRefunded(error)) {
      // Nothing was refunded: free the order for a retry and give back the cap.
      const err = error as { message?: string; statusCode?: number; error?: { code?: string; description?: string } };
      console.error(`[refund] Razorpay refund failed order=${orderId}:`, {
        message: err.message ?? null,
        statusCode: err.statusCode ?? null,
        rzpCode: err.error?.code ?? null,
        rzpDescription: err.error?.description ?? null,
      });
      try {
        await db.runTransaction(async (tx) => {
          tx.set(payRef, { refund: null }, { merge: true });
          if (quote.percent === 100) {
            refs.forEach((ref, i) => tx.set(ref, { fullRefunds: counts[i], uid, updatedAt: Date.now() }, { merge: true }));
          }
        });
      } catch (rollbackError) {
        console.error(`[refund] Rollback failed order=${orderId} (order stays 'processing'):`, rollbackError);
      }
      throw new RefundError('refund_failed', 'We could not process the refund right now. Please try again in a moment.', 502);
    }
    // Already refunded at Razorpay (e.g. from the dashboard): just finish up.
    console.warn(`[refund] Razorpay reports order=${orderId} already refunded; revoking access`);
  }

  let accessRevoked = false;
  try {
    await revokeOrderAccess(uid, orderId, {
      source: 'app',
      razorpayRefundId,
      amountPaise: quote.amountPaise,
      percent: quote.percent,
      label: quote.label,
    });
    accessRevoked = true;
  } catch (error) {
    // The money is already back with the user. The Razorpay refund webhook
    // revokes access too, so log loudly and let it finish the job.
    console.error(`[refund] Refund issued but access revoke failed order=${orderId}:`, error);
  }

  return {
    orderId,
    percent: quote.percent,
    label: quote.label,
    refundedAmountPaise: quote.amountPaise,
    paidAmountPaise: Number(record.amount),
    personas: readPersonaList(record.personas),
    accessRevoked,
  };
}

/**
 * Razorpay told us (webhook) that a payment was refunded, whoever started it.
 * Any refund, full or partial, ends access to that order's personas.
 */
export async function applyRazorpayRefundEvent(args: {
  orderId: string;
  refundId?: string | null;
  amountPaise?: number;
}): Promise<'revoked' | 'noop' | 'unknown_order'> {
  const snap = await db.collection(PAYMENTS_COLLECTION).doc(args.orderId).get();
  if (!snap.exists) return 'unknown_order';
  const record = (snap.data() || {});
  if (typeof record.uid !== 'string') return 'unknown_order';

  const changed = await revokeOrderAccess(record.uid, args.orderId, {
    source: 'dashboard',
    razorpayRefundId: args.refundId ?? null,
    amountPaise: args.amountPaise,
  });
  return changed ? 'revoked' : 'noop';
}