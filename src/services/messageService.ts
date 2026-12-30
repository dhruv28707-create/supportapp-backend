import { db } from '../config/firebaseAdmin';
import type { ChatTurn } from './chatTurn';
import {
  PLAN_CONFIG,
  PlanType,
  DEFAULT_PLAN,
  LimitReachedError,
  PERSONALITIES,
  isPersonalityAllowed,
  getRefillThresholdCount,
} from '../constants';
import { SUBSCRIPTIONS_COLLECTION, PAYMENTS_COLLECTION } from './subscriptionService';

export interface UserMessageState {
  plan: PlanType;
  messageCount: number;
  lastResetAt: number;
  /** Active paid/trial term end (epoch ms), else null. */
  expiresAt: number | null;
  /** True while the 5-day Ultimate free trial is active. */
  isTrial: boolean;
  /** Trial end (epoch ms) while a trial is active, else null. */
  trialEndsAt: number | null;
  /** Permanent: the account has consumed its one free trial. */
  trialUsed: boolean;
  /** Server-verified developer account: premium access, no quota writes. */
  isDeveloper: boolean;
  /** Developer accounts are never quota-limited. */
  unlimited: boolean;
  /** Personas the user bought (empty for free, trial and legacy plan-wide grants). */
  personas: string[];
  /** Billing period of the current paid term, else null. */
  period: 'monthly' | 'yearly' | null;
  /**
   * When the refill countdown started (epoch ms), else null. Threshold plans
   * (Pro/Ultimate) start it when usage first reaches 75% of the allowance.
   */
  refillStartedAt: number | null;
}

interface SubscriptionState {
  plan: PlanType;
  messageCount: number;
  lastResetAt: number;
  expiresAt: number | null;
  isTrial: boolean;
  trialEndsAt: number | null;
  trialUsed: boolean;
  isDeveloper: boolean;
  unlimited: boolean;
  personas: string[];
  period: 'monthly' | 'yearly' | null;
  refillStartedAt: number | null;
}

/** Plan reported for developer accounts; all personas are unlocked. */
const DEVELOPER_PLAN: PlanType = 'ultimate';

function developerSubscriptionState(): SubscriptionState {
  return {
    plan: DEVELOPER_PLAN,
    messageCount: 0,
    lastResetAt: Date.now(),
    expiresAt: null,
    isTrial: false,
    trialEndsAt: null,
    trialUsed: false,
    isDeveloper: true,
    unlimited: true,
    personas: [],
    period: null,
    refillStartedAt: null,
  };
}

function developerMessageState(): UserMessageState {
  return { ...developerSubscriptionState() };
}

function toEpochMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { toDate?: unknown }).toDate === 'function'
  ) {
    const date = (value as { toDate: () => Date }).toDate();
    return date instanceof Date ? date.getTime() : null;
  }
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? null : parsed;
}

function normalizeState(data: Record<string, unknown>): SubscriptionState {
  const planRaw = typeof data.plan === 'string' ? data.plan : '';
  const plan: PlanType = (PLAN_CONFIG as Record<string, unknown>)[planRaw]
    ? (planRaw as PlanType)
    : DEFAULT_PLAN;

  const rawCount = typeof data.messageCount === 'number' ? data.messageCount : 0;

  return {
    plan,
    messageCount: Math.max(0, Math.floor(rawCount)),
    lastResetAt: typeof data.lastResetAt === 'number' ? data.lastResetAt : 0,
    expiresAt: toEpochMs(data.expiresAt),
    isTrial: data.isTrial === true,
    trialEndsAt: toEpochMs(data.trialEndsAt),
    trialUsed: data.trialUsed === true,
    isDeveloper: data.isDeveloper === true || data.developer === true,
    unlimited: data.unlimited === true,
    personas: Array.isArray(data.personas)
      ? data.personas.filter((p): p is string => typeof p === 'string')
      : [],
    period: data.period === 'monthly' || data.period === 'yearly' ? data.period : null,
    refillStartedAt: toEpochMs(data.refillStartedAt),
  };
}

/** Minimal snapshot surface (satisfied by admin snapshots and tx.get()). */
interface QuotaDocSnapshot {
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

/**
 * Derives raw subscription state from `subscriptions/{uid}`. On a missing
 * doc, falls back to legacy `users/{uid}` only when backed by a verified
 * paid payment record (users docs may be client-writable). Shared by the
 * plain read path and the consume transaction — the transaction MUST use
 * this same derivation so a burst cannot see different rules than the cap.
 */
async function resolveSubscriptionState(
  getDoc: (reference: FirebaseFirestore.DocumentReference) => Promise<QuotaDocSnapshot>,
  uid: string,
  now: number
): Promise<SubscriptionState> {
  // Both docs are needed on almost every path, so read them together: one
  // network round trip instead of two sequential ones (the plan read sits on
  // the app's start-up path, where each round trip to Firestore is felt).
  const userRead = getDoc(db.collection('users').doc(uid));
  // A rejected users read is handled where it is awaited below; this keeps an
  // early rejection from being reported as unhandled while the sub doc loads.
  userRead.catch(() => undefined);
  const subSnap = await getDoc(db.collection(SUBSCRIPTIONS_COLLECTION).doc(uid));

  if (subSnap.exists) {
    const subState = normalizeState(subSnap.data() || {});
    // The protected users/{uid}.isDeveloper flag outranks a subscription doc
    // that predates a manual grant (the grant script writes both, but a flag
    // set outside the script must still win over a stale free sub doc).
    if (!subState.isDeveloper && !subState.unlimited) {
      try {
        const userSnap = await userRead;
        const userData = userSnap.data() || {};
        if (userData.isDeveloper === true || userData.developer === true) {
          return developerSubscriptionState();
        }
      } catch (error) {
        console.error(`[quota] Developer flag lookup failed uid=${uid.slice(0, 8)}:`, error);
      }
    }
    return subState;
  }

  const userSnap = await userRead;
  if (userSnap.exists) {
    const userData = userSnap.data() || {};
    // Developer flag on the profile is server-only (rules protect it). This
    // covers a freshly granted account before its ID token is refreshed.
    if (userData.isDeveloper === true || userData.developer === true) {
      return developerSubscriptionState();
    }
    const legacy = normalizeState(userData);
    const orderId =
      typeof userData.razorpayOrderId === 'string' ? userData.razorpayOrderId : null;
    if (
      legacy.plan !== DEFAULT_PLAN &&
      legacy.expiresAt !== null &&
      legacy.expiresAt > now &&
      orderId !== null
    ) {
      const paymentSnap = await getDoc(db.collection(PAYMENTS_COLLECTION).doc(orderId));
      if (paymentSnap.exists && paymentSnap.data()?.status === 'paid') {
        return { ...legacy, lastResetAt: now };
      }
    }
  }

  return {
    plan: DEFAULT_PLAN,
    messageCount: 0,
    lastResetAt: now,
    expiresAt: null,
    isTrial: false,
    trialEndsAt: null,
    trialUsed: false,
    isDeveloper: false,
    unlimited: false,
    personas: [],
    period: null,
    refillStartedAt: null,
  };
}

/** Snapshot getter over plain (non-transactional) Firestore reads. */
function dbGetDoc(reference: FirebaseFirestore.DocumentReference): Promise<QuotaDocSnapshot> {
  return reference.get();
}

/**
 * Reads subscription state from server-only `subscriptions/{uid}`. On a
 * missing doc, falls back to legacy `users/{uid}` only when backed by a
 * verified paid payment record (users docs may be client-writable).
 */
function loadSubscriptionState(uid: string): Promise<SubscriptionState> {
  return resolveSubscriptionState(dbGetDoc, uid, Date.now());
}

/** Applies subscription expiry: an expired paid plan is downgraded to free. */
function applyExpiry(state: SubscriptionState, now: number): SubscriptionState {
  if (state.isDeveloper || state.unlimited) return state;
  if (
    state.plan !== DEFAULT_PLAN &&
    state.expiresAt !== null &&
    now >= state.expiresAt
  ) {
    // Downgrade resets quota so the user starts fresh on free. `trialUsed`
    // survives via the spread.
    return {
      ...state,
      plan: DEFAULT_PLAN,
      expiresAt: null,
      messageCount: 0,
      isTrial: false,
      trialEndsAt: null,
      // Bought personas must not survive expiry: a later purchase would
      // otherwise silently re-grant them.
      personas: [],
      period: null,
      refillStartedAt: null,
    };
  }
  return state;
}

/** Next refill instant (epoch ms), or null while a threshold plan's countdown hasn't started. */
export function getNextRefreshAt(
  plan: PlanType,
  state: { lastResetAt: number; refillStartedAt: number | null }
): number | null {
  const config = PLAN_CONFIG[plan];
  if (config.refillMode === 'threshold') {
    return state.refillStartedAt === null ? null : state.refillStartedAt + config.refreshMs;
  }
  return state.lastResetAt + config.refreshMs;
}

/**
 * Applies the quota window rules to a state, without writing:
 *  - rolling (free): refresh once `refreshMs` passed since `lastResetAt`.
 *  - threshold (Pro/Ultimate): the countdown starts when usage reaches 75%
 *    of the allowance (this also self-heals states written before this rule
 *    existed) and, once `refreshMs` has passed, the count resets to 0.
 * `changed` tells callers whether the stored doc is now out of date.
 */
function rollQuota(
  state: SubscriptionState,
  now: number
): { state: SubscriptionState; changed: boolean } {
  const config = PLAN_CONFIG[state.plan];
  let { messageCount, lastResetAt, refillStartedAt } = state;
  let changed = false;

  if (config.refillMode === 'threshold') {
    if (refillStartedAt === null && messageCount >= getRefillThresholdCount(config.limit)) {
      refillStartedAt = now;
      changed = true;
    }
    if (refillStartedAt !== null && now >= refillStartedAt + config.refreshMs) {
      messageCount = 0;
      refillStartedAt = null;
      lastResetAt = now;
      changed = true;
    }
  } else if (now - lastResetAt >= config.refreshMs) {
    messageCount = 0;
    lastResetAt = now;
    refillStartedAt = null;
    changed = true;
  }

  return { state: { ...state, messageCount, lastResetAt, refillStartedAt }, changed };
}

/** Fields persisted whenever quota or plan state changes (merge write). */
function persistedFields(state: SubscriptionState, now: number): Record<string, unknown> {
  return {
    plan: state.plan,
    expiresAt: state.expiresAt,
    messageCount: state.messageCount,
    lastResetAt: state.lastResetAt,
    refillStartedAt: state.refillStartedAt,
    personas: state.personas,
    period: state.period,
    updatedAt: now,
    isTrial: state.isTrial,
    trialEndsAt: state.trialEndsAt,
  };
}

/**
 * Whether the user may chat with `personality` right now. Server-side source
 * of truth for persona access:
 *  - developers: every persona
 *  - free plan:  the free personas only
 *  - trial:      all personas
 *  - bought personas (`personas` list): free personas + the bought ones
 *  - legacy plan-wide grants (no list): the old plan-rank rule, so users who
 *    paid before per-persona pricing keep exactly what they bought
 */
export function isPersonaAllowedForState(
  state: Pick<UserMessageState, 'plan' | 'isTrial' | 'isDeveloper' | 'unlimited' | 'personas'>,
  personality: string
): boolean {
  if (!(PERSONALITIES as readonly string[]).includes(personality)) return false;
  if (state.isDeveloper || state.unlimited) return true;
  if (state.plan === DEFAULT_PLAN) return isPersonalityAllowed(DEFAULT_PLAN, personality);
  if (state.isTrial) return true;
  if (state.personas.length > 0) {
    return isPersonalityAllowed(DEFAULT_PLAN, personality) || state.personas.includes(personality);
  }
  return isPersonalityAllowed(state.plan, personality);
}

// Plan-state reads are always fresh from Firestore (no cache), so every
// serverless instance sees coherent state.

function toMessageState(state: SubscriptionState): UserMessageState {
  return {
    plan: state.plan,
    messageCount: state.messageCount,
    lastResetAt: state.lastResetAt,
    expiresAt: state.expiresAt,
    isTrial: state.isTrial,
    trialEndsAt: state.trialEndsAt,
    trialUsed: state.trialUsed,
    isDeveloper: state.isDeveloper,
    unlimited: state.unlimited,
    personas: state.personas,
    period: state.period,
    refillStartedAt: state.refillStartedAt,
  };
}

/**
 * Effective plan (expiry applied, window refreshed) without consuming
 * anything. Used for read-only decisions like persona gating.
 */
export async function getPlanState(
  uid: string,
  developer = false
): Promise<UserMessageState> {
  if (developer) return developerMessageState();

  const now = Date.now();
  const state = applyExpiry(await loadSubscriptionState(uid), now);
  if (state.isDeveloper || state.unlimited) return developerMessageState();

  return toMessageState(rollQuota(state, now).state);
}

/**
 * Consumes one message of quota. Throws LimitReachedError at the limit. Call
 * only after a successful AI reply so failures don't burn allowance.
 *
 * Always transactional: plan state and count are re-read INSIDE the
 * transaction and the write happens only when `count < plan limit`. Firestore
 * serializes transactions on the document, so concurrent consumes commit one
 * after another and the plan cap is a true hard cap — a burst of any size can
 * never push messageCount past the limit. The pre-AI gate in /chat is only a
 * fast-fail hint, never the enforcement point.
 *
 * On Pro/Ultimate, the transaction that takes usage to 75% of the allowance
 * also stamps `refillStartedAt`; the refill countdown (3h / 2h) runs from
 * that instant, entirely server-side.
 */
export async function consumeMessage(
  uid: string,
  developer = false,
  turn?: ChatTurn,
  reply?: string
): Promise<{ success: true }> {
  if (developer && !turn) return { success: true };

  const now = Date.now();
  const subRef = db.collection(SUBSCRIPTIONS_COLLECTION).doc(uid);

  const blocked = await db.runTransaction(
    async (tx): Promise<{ nextRefreshAt: number; plan: PlanType } | null> => {
      const receipt = await turn?.read(tx);
      if (developer || receipt?.charged) {
        await turn?.write(tx, reply, Boolean(receipt?.complete && reply));
        return null;
      }
      const rawState = await resolveSubscriptionState((reference) => tx.get(reference), uid, now);
      const expired = applyExpiry(rawState, now);
      // Premium state arrived mid-flight (grant or developer flag racing this
      // consume): never write a counter for it.
      if (expired.isDeveloper || expired.unlimited) {
        await turn?.write(tx, reply, false);
        return null;
      }

      const downgraded = expired.plan !== rawState.plan || expired.expiresAt !== rawState.expiresAt;
      const { state, changed } = rollQuota(expired, now);
      const config = PLAN_CONFIG[state.plan];

      // Hard cap on the fresh in-transaction read: this comparison can never
      // be bypassed by another request reading a stale count, because the
      // write only commits with this read's snapshot.
      if (state.messageCount >= config.limit) {
        // Persist a self-healed countdown / downgrade even though we refuse.
        if (changed || downgraded) {
          tx.set(subRef, persistedFields(state, now), { merge: true });
        }
        return {
          nextRefreshAt: getNextRefreshAt(state.plan, state) ?? now + config.refreshMs,
          plan: state.plan,
        };
      }

      const messageCount = state.messageCount + 1;
      let { refillStartedAt } = state;
      if (
        config.refillMode === 'threshold' &&
        refillStartedAt === null &&
        messageCount >= getRefillThresholdCount(config.limit)
      ) {
        refillStartedAt = now;
      }

      // Explicit full write (not increment): a rolled window must persist
      // count N+1 from the fresh base, not grow the stale stored value.
      const next: SubscriptionState = { ...state, messageCount, refillStartedAt };
      const fields = persistedFields(next, now);
      if (state.plan === DEFAULT_PLAN) {
        fields.expiresAt = null;
        fields.isTrial = false;
        fields.trialEndsAt = null;
      }
      // Finish transcript reads before the first transaction write.
      await turn?.write(tx, reply, false);
      tx.set(subRef, fields, { merge: true });
      return null;
    }
  );

  if (blocked) throw new LimitReachedError(blocked.nextRefreshAt, blocked.plan);
  turn?.committed();
  return { success: true };
}

/**
 * Read path for GET /api/user/plan: current state, persisting a rolled-over
 * window, started countdown or expiry downgrade best-effort so other
 * endpoints see it too.
 */
export async function checkAndResetOnly(
  uid: string,
  developer = false
): Promise<UserMessageState> {
  if (developer) return developerMessageState();

  const now = Date.now();
  const raw = await loadSubscriptionState(uid);
  const expired = applyExpiry(raw, now);
  if (expired.isDeveloper || expired.unlimited) return developerMessageState();

  const downgraded = expired.plan !== raw.plan || expired.expiresAt !== raw.expiresAt;
  const { state, changed } = rollQuota(expired, now);

  if (changed || downgraded) {
    try {
      await db
        .collection(SUBSCRIPTIONS_COLLECTION)
        .doc(uid)
        .set(persistedFields(state, now), { merge: true });
    } catch (error) {
      console.error(`[quota] State persist failed uid=${uid.slice(0, 8)}:`, error);
    }
  }

  return toMessageState(state);
}
