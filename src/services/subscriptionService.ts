import { createHash } from 'crypto';
import { db } from '../config/firebaseAdmin';
import { DocumentData } from 'firebase-admin/firestore';
import {
  tierToPlan,
  PlanType,
  DEFAULT_PLAN,
  TRIAL_PLAN,
  ULTIMATE_TRIAL_MS,
} from '../constants';

/** Fields written by grantPlanAndMarkPaid into the payments doc (merge). */
interface PaidPaymentFields {
  status: 'paid';
  razorpay_payment_id: string | null;
  plan: PlanType;
  paidAt: Date;
  uid: string;
  tier: string;
  amount: number | null;
  grantedAt: number;
}

/**
 * Server-only collections. The frontend never writes here, so plan state
 * can't be forged by users.
 */
export const SUBSCRIPTIONS_COLLECTION = 'subscriptions';
export const PAYMENTS_COLLECTION = 'payments';

/**
 * Server-only anti-churn ledger for the once-ever free trial.
 *
 * `subscriptions/{uid}.trialUsed` alone is not durable: DELETE /api/account
 * deliberately wipes the subscription doc, and account deletion also deletes
 * the Firebase Auth record — which makes the same email sign-up-able again
 * with a fresh uid and a fresh creationTime. Without this ledger, an abuser
 * could churn trial -> cancel -> delete -> re-signup forever to farm the
 * 5-day Ultimate trial (and unbounded free quota resets).
 *
 * Docs here are keyed by uid AND by hashed email, so the guard survives:
 *   - uid reset (account deletion + same-email re-signup), via the email key
 *   - new email on an old device is blocked only for password accounts where
 *     the uid key still applies — email-keyed guard covers the realistic case
 *     (Google signup reuses the same email).
 *
 * These docs deliberately NOT deleted by the account-deletion flow (this is
 * billing-integrity metadata, not user content — it contains no message
 * data). Firestore rules keep it server-only.
 */
export const TRIAL_GUARDS_COLLECTION = 'trialGuards';

/** Doc id for a uid-keyed trial guard. */
export function trialGuardKey(uid: string): string {
  return `uid_${uid}`;
}

/** Doc id for an email-keyed trial guard (hash of the lowercased email). */
export function trialEmailGuardKey(email: string): string {
  return `email_${createHash('sha256')
    .update(email.trim().toLowerCase())
    .digest('hex')}`;
}

/** Subscription status on subscriptions/{uid}. Missing/unknown reads as active. */
export type SubscriptionStatus = 'active' | 'cancelled';

/** Normalizes a stored status value, treating missing/unknown as 'active'. */
export function normalizeStatus(value: unknown): SubscriptionStatus {
  return value === 'cancelled' ? 'cancelled' : 'active';
}

/** Reads a stored persona list defensively (anything else -> []). */
export function readPersonaList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string') : [];
}

/** Expiry timestamp (ms) for a tier — 1 year for yearly, 1 month otherwise. */
export function computeExpiresAtMs(
  tier: string,
  fromMs: number = Date.now()
): number | null {
  if (!tierToPlan(tier)) return null;

  // Month-end clamp + UTC math: Jan 31 +1mo -> Feb 28 (not Mar 3), and no DST
  // shift. Uses UTC getters/setters throughout.
  const from = new Date(fromMs);
  const day = from.getUTCDate();
  const expires = new Date(fromMs);
  if (tier.endsWith('_yearly')) {
    expires.setUTCFullYear(expires.getUTCFullYear() + 1);
  } else {
    expires.setUTCMonth(expires.getUTCMonth() + 1);
  }
  // Overflowed into the next month (e.g. Feb has no 31st): clamp to the last
  // day of the intended month.
  if (expires.getUTCDate() < day) {
    expires.setUTCDate(0);
  }
  return expires.getTime();
}

/**
 * Grants a paid plan and marks the payment paid, idempotently. Call only
 * after authoritative verification (signature + Razorpay fetch + amount).
 * Transactional on payments/{orderId} so concurrent verify/webhook races on
 * the same order grant exactly once.
 */
export async function grantPlanAndMarkPaid(
  uid: string,
  tier: string,
  orderId: string,
  paymentId?: string
): Promise<PlanType> {
  const plan = tierToPlan(tier);
  if (!plan) throw new Error('Invalid tier');

  const now = Date.now();
  const payRef = db.collection(PAYMENTS_COLLECTION).doc(orderId);
  const subRef = db.collection(SUBSCRIPTIONS_COLLECTION).doc(uid);

  const grantedPlan = await db.runTransaction(async (tx) => {
    const paySnap = await tx.get(payRef);
    const subSnap = await tx.get(subRef);
    const record: DocumentData = paySnap.exists ? paySnap.data() || {} : {};

    // Idempotency: a concurrent path already granted this order. Ownership
    // is still enforced on replay.
    if (record.status === 'paid') {
      if (record.uid !== undefined && record.uid !== uid) {
        throw new Error(`Order ${orderId} belongs to a different uid; refusing to grant`);
      }
      return tierToPlan(String(record.tier ?? tier)) ?? plan;
    }

    // Defensive re-check: the doc must still describe the same order.
    if (record.uid !== undefined && record.uid !== uid) {
      throw new Error(`Order ${orderId} belongs to a different uid; refusing to grant`);
    }

    // Use the record's own amount/tier so the grant matches what the order
    // was created with, never a client-supplied value.
    const recordTier = typeof record.tier === 'string' ? record.tier : tier;
    const effectivePlan = tierToPlan(recordTier) ?? plan;
    const expiresAt = computeExpiresAtMs(recordTier);

    // Per-persona orders carry the bought personas. They are merged with
    // personas from a still-running paid term of the same plan (the order
    // handler refuses a plan mismatch), so adding a persona never drops one.
    const boughtPersonas = readPersonaList(record.personas);
    const current: DocumentData = subSnap.exists ? subSnap.data() || {} : {};
    const termStillRunning =
      current.plan === effectivePlan &&
      normalizeStatus(current.status) === 'active' &&
      current.isTrial !== true &&
      typeof current.expiresAt === 'number' &&
      current.expiresAt > now;
    const personas =
      boughtPersonas.length > 0
        ? Array.from(
            new Set([...(termStillRunning ? readPersonaList(current.personas) : []), ...boughtPersonas])
          )
        : [];
    const period: 'monthly' | 'yearly' = recordTier.endsWith('_yearly') ? 'yearly' : 'monthly';

    const paidFields: PaidPaymentFields = {
      status: 'paid',
      razorpay_payment_id: paymentId ?? null,
      plan: effectivePlan,
      paidAt: new Date(now),
      uid,
      tier: recordTier,
      amount: typeof record.amount === 'number' ? record.amount : null,
      grantedAt: now,
    };

    tx.set(subRef, {
      plan: effectivePlan,
      // A re-grant after cancel must clear the cancelled marker.
      status: 'active',
      expiresAt,
      messageCount: 0,
      lastResetAt: now,
      updatedAt: now,
      lastOrderId: orderId,
      // Bought personas (empty array = legacy plan-wide grant). A fresh paid
      // term always restarts the quota and its refill countdown.
      personas,
      period,
      refillStartedAt: null,
      // A purchase replaces trial state; `trialUsed` is preserved by the
      // merge so a second trial can never start after subscribing.
      isTrial: false,
      trialEndsAt: null,
    }, { merge: true });

    tx.set(payRef, paidFields, { merge: true });

    return effectivePlan;
  });
  return grantedPlan;
}

/**
 * Cancels the subscription: plan drops to free, perks end now. Idempotent.
 * One-time Razorpay orders have no server-side subscription entity, so this
 * only flips local state (a Razorpay subscription id, if ever present, is
 * cancelled best-effort by the caller first).
 */
export async function cancelUserSubscription(uid: string): Promise<boolean> {
  const now = Date.now();

  const subRef = db.collection(SUBSCRIPTIONS_COLLECTION).doc(uid);
  const snap = await subRef.get();

  if (!snap.exists) return false;

  const data = snap.data() || {};
  if (normalizeStatus(data.status) !== 'active' || data.plan === DEFAULT_PLAN) {
    return false;
  }

  await subRef.set(
    {
      plan: DEFAULT_PLAN,
      status: 'cancelled',
      expiresAt: null,
      messageCount: typeof data.messageCount === 'number' ? data.messageCount : 0,
      lastResetAt: typeof data.lastResetAt === 'number' ? data.lastResetAt : now,
      lastOrderId: typeof data.lastOrderId === 'string' ? data.lastOrderId : null,
      cancelledAt: new Date(now),
      updatedAt: now,
      personas: [],
      period: null,
      refillStartedAt: null,
      // Cancelling a trial ends it; `trialUsed` stays true (merge preserves it).
      isTrial: false,
      trialEndsAt: null,
    },
    { merge: true }
  );

  return true;
}

/** Why a trial start was refused. */
export type TrialRefusalCode = 'trial_already_used' | 'already_subscribed';

export class TrialNotAllowedError extends Error {
  constructor(public readonly code: TrialRefusalCode) {
    super(
      code === 'trial_already_used'
        ? 'Free trial already used'
        : 'Account already has an active plan'
    );
    this.name = 'TrialNotAllowedError';
  }
}

export interface TrialGrant {
  plan: PlanType;
  startedAt: number;
  expiresAt: number;
}

/**
 * Grants the 7-day Premium trial, transactionally. The transaction makes
 * the one-trial-per-account guard atomic under concurrent calls and also
 * backs the guard by durable `trialGuards` docs (uid-keyed + email-keyed)
 * that survive account deletion, so deleting and re-signing up can never
 * reset the once-ever flag.
 * Account-age eligibility is checked by the route (needs the Auth record).
 */
export async function startUltimateTrial(
  uid: string,
  email?: string | null
): Promise<TrialGrant> {
  const now = Date.now();
  const expiresAt = now + ULTIMATE_TRIAL_MS;
  const subRef = db.collection(SUBSCRIPTIONS_COLLECTION).doc(uid);
  const guardUidRef = db.collection(TRIAL_GUARDS_COLLECTION).doc(trialGuardKey(uid));
  const guardEmailId = email ? trialEmailGuardKey(email) : null;
  const guardEmailRef = guardEmailId
    ? db.collection(TRIAL_GUARDS_COLLECTION).doc(guardEmailId)
    : null;

  const granted = await db.runTransaction(async (tx) => {
    const subSnap = await tx.get(subRef);
    const uidGuardSnap = await tx.get(guardUidRef);
    const emailGuardSnap = guardEmailRef ? await tx.get(guardEmailRef) : null;

    const data = subSnap.exists ? subSnap.data() || {} : {};
    const subTrialUsed = data.trialUsed === true;
    const uidGuardUsed = uidGuardSnap.exists && uidGuardSnap.data()?.trialUsed === true;
    const emailGuardUsed =
      guardEmailRef !== null && emailGuardSnap!.exists && emailGuardSnap!.data()?.trialUsed === true;

    const trialAlreadyUsed = subTrialUsed || uidGuardUsed || emailGuardUsed;

    if (data.isDeveloper === true || data.developer === true) {
      // Developer accounts already have Ultimate; don't consume their trial.
      throw new TrialNotAllowedError('already_subscribed');
    }

    if (trialAlreadyUsed) {
      // Backfill missing guards + the legacy sub-doc flag inside the same
      // transaction, so accounts that trialed before this ledger existed
      // (or any partially-written state) are durably sealed from now on.
      if (!uidGuardSnap.exists) {
        tx.set(guardUidRef, { trialUsed: true, uid, grantedAt: now }, { merge: false });
      }
      if (guardEmailRef && !emailGuardSnap!.exists) {
        tx.set(
          guardEmailRef,
          { trialUsed: true, uid, emailKey: guardEmailId, grantedAt: now },
          { merge: false }
        );
      }
      if (subSnap.exists && !subTrialUsed) {
        tx.set(subRef, { trialUsed: true, updatedAt: now }, { merge: true });
      } else if (!subSnap.exists) {
        // Fresh signup racing the guard (e.g. post-deletion re-signup):
        // seed the doc so plan reads report trialUsed instead of showing
        // a "trial available" CTA that would 409 when tapped.
        tx.set(subRef, { trialUsed: true, updatedAt: now }, { merge: true });
      }
      throw new TrialNotAllowedError('trial_already_used');
    }

    const rawPlan = typeof data.plan === 'string' ? data.plan : '';
    const currentPlan: PlanType =
      rawPlan === 'pro' ? 'pro' : rawPlan === 'ultimate' ? 'ultimate' : DEFAULT_PLAN;
    if (currentPlan !== DEFAULT_PLAN) {
      throw new TrialNotAllowedError('already_subscribed');
    }

    tx.set(
      subRef,
      {
        plan: TRIAL_PLAN,
        status: 'active',
        isTrial: true,
        trialStartedAt: now,
        trialEndsAt: expiresAt,
        // Permanent marker: merge writes elsewhere never clear it.
        trialUsed: true,
        // `expiresAt` drives the standard expiry downgrade, so the trial ends
        // through the same path as a paid term.
        expiresAt,
        messageCount: 0,
        lastResetAt: now,
        updatedAt: now,
        // Trial opens every persona, so no list; fresh quota countdown.
        personas: [],
        period: null,
        refillStartedAt: null,
      },
      { merge: true }
    );

    // Durable, deletion-proof records of the one trial (uid + hashed email).
    tx.set(guardUidRef, { trialUsed: true, uid, grantedAt: now }, { merge: false });
    if (guardEmailRef) {
      tx.set(
        guardEmailRef,
        { trialUsed: true, uid, emailKey: guardEmailId, grantedAt: now },
        { merge: false }
      );
    }

    return { plan: TRIAL_PLAN, startedAt: now, expiresAt };
  });

  // Plan reads are uncached, so the new trial is visible immediately everywhere.
  return granted;
}