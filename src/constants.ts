/**
 * Quota per plan.
 *  - `rolling`:   the window starts at `lastResetAt` and refreshes `refreshMs`
 *                 later no matter how much was used (free plan, unchanged).
 *  - `threshold`: the refill countdown starts only once the user has used 75%
 *                 of the allowance; `refreshMs` later the count resets to 0
 *                 (Pro 3h, Ultimate 2h). Below 75% nothing ticks.
 */
export const PLAN_CONFIG = {
  free: { limit: 20, refreshMs: 5 * 60 * 60 * 1000, refillMode: 'rolling' },
  pro: { limit: 100, refreshMs: 3 * 60 * 60 * 1000, refillMode: 'threshold' },
  ultimate: { limit: 200, refreshMs: 2 * 60 * 60 * 1000, refillMode: 'threshold' },
} as const;

export type PlanType = keyof typeof PLAN_CONFIG;

export const DEFAULT_PLAN: PlanType = 'free';

export const PERSONALITIES = [
  'Father',
  'Mother',
  'Sister',
  'Brother',
  'Best Friend',
  'Mentor',
  'Guide',
  'Stranger',
] as const;

export type PersonalityType = (typeof PERSONALITIES)[number];

/** Rank of each plan: a higher plan unlocks everything a lower one does. */
const PLAN_RANK: Record<PlanType, number> = { free: 0, pro: 1, ultimate: 2 };

/**
 * Plan-based persona gating, enforced server-side in the chat handler.
 * Each persona lists the LOWEST plan that unlocks it:
 *  - free:     Sister, Brother (all that is left once the 7-day trial ends)
 *  - pro:      + Father, Mother, Best Friend, Mentor
 *  - ultimate: + Guide, Stranger (all 8)
 * Keep this in sync with TIER_UNLOCKS in the frontend constants.
 */
export const PERSONALITY_MIN_PLAN: Record<PersonalityType, PlanType> = {
  Father: 'pro',
  Mother: 'pro',
  Sister: 'free',
  Brother: 'free',
  'Best Friend': 'pro',
  Mentor: 'pro',
  Guide: 'ultimate',
  Stranger: 'ultimate',
};

/** Personas available on the free plan (derived from PERSONALITY_MIN_PLAN). */
export const FREE_PERSONALITIES: readonly string[] = PERSONALITIES.filter(
  (p) => PERSONALITY_MIN_PLAN[p] === 'free'
);

/** Lowest plan that unlocks `personality`, or null for an unknown persona. */
export function getRequiredPlan(personality: string): PlanType | null {
  return (PERSONALITY_MIN_PLAN as Record<string, PlanType | undefined>)[personality] ?? null;
}

/**
 * The anonymous listener persona. Replies carry `storeHistory: false` and
 * the system prompt assumes zero user identity.
 */
export const STRANGER_PERSONALITY = 'Stranger' as const;

export function isStrangerPersonality(personality: string): boolean {
  return personality === STRANGER_PERSONALITY;
}

export function isPersonalityAllowed(plan: PlanType, personality: string): boolean {
  const required = getRequiredPlan(personality);
  if (!required) return false; // unknown persona
  return PLAN_RANK[plan] >= PLAN_RANK[required];
}

/**
 * Legacy client aliases, coerced server-side so old app versions and stored
 * values keep working: 'BestFriend' (no space).
 * Anything else unknown is still rejected with a 400.
 */
export const PERSONALITY_ALIASES: Record<string, string> = {
  BestFriend: 'Best Friend',
};

/**
 * Personas that were removed from the app. Old app builds may still send
 * them, so the chat handler answers with a clear "please update" error
 * instead of the generic "Invalid personality" list. Display name per key
 * ('BF' / 'GF' were legacy shorthands).
 */
const RETIRED_PERSONALITY_LABELS: Record<string, string> = {
  Friend: 'Friend',
  Husband: 'Husband',
  Wife: 'Wife',
  Boyfriend: 'Boyfriend',
  Girlfriend: 'Girlfriend',
  BF: 'Boyfriend',
  GF: 'Girlfriend',
};

/** Display name of a removed persona, or null when `value` is not one. */
export function getRetiredPersonalityLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return Object.prototype.hasOwnProperty.call(RETIRED_PERSONALITY_LABELS, value)
    ? RETIRED_PERSONALITY_LABELS[value]
    : null;
}

/**
 * Guide path aliases, applied after lowercasing. The Guide has two paths now
 * (spiritual, humanity); the removed faith overlays map onto them so old
 * clients keep working. Truly unknown values are still rejected with a 400.
 */
export const RELIGION_ALIASES: Record<string, string> = {
  // The Guide now has two paths: spiritual and humanity. Older app versions
  // and stored chats may still send one of the removed faith overlays or
  // "secular"; they are answered on the closest neutral path, never rejected.
  islamic: 'spiritual',
  muslim: 'spiritual',
  hindu: 'spiritual',
  christian: 'spiritual',
  buddhist: 'spiritual',
  jewish: 'spiritual',
  secular: 'humanity',
};

export class LimitReachedError extends Error {
  constructor(
    public readonly nextRefreshAt: number,
    public readonly plan: PlanType
  ) {
    super('Message limit reached');
    this.name = 'LimitReachedError';
  }
}

// Three sequential attempts fit inside the mobile client's 45-second idle limit.
export const AI_TIMEOUT_MS = 9000;
export const CHAT_MODELS = {
  primary: 'qwen/qwen3.8-27b',
  fallback: 'openai/gpt-oss-20b',
  final: 'nvidia/nemotron-3.5-lightning:free',
} as const;

// Keep billing identifiers for existing orders, refunds and subscription terms.
// New prices come exclusively from the personality pricing matrix.
export type Tier = 'pro_monthly' | 'pro_yearly' | 'ultimate_monthly' | 'ultimate_yearly';

const TIER_TO_PLAN: Record<Tier, PlanType> = {
  pro_monthly: 'pro',
  pro_yearly: 'pro',
  ultimate_monthly: 'ultimate',
  ultimate_yearly: 'ultimate',
};

/** Maps a Razorpay checkout tier to an app plan, or null if unknown. */
export function tierToPlan(tier: string): PlanType | null {
  return (TIER_TO_PLAN as Record<string, PlanType | undefined>)[tier] ?? null;
}

// Quota refill visibility (UX gate, not quota accounting): the refill
// countdown is only surfaced once >= 75% of the plan quota is used (or the
// limit is hit). Below that clients hide it. The quota window itself still
// rolls on lastResetAt.

/** Fraction of quota used at/above which the refill countdown is surfaced. */
export const QUOTA_REFILL_VISIBILITY_THRESHOLD = 0.75;

/** Messages used at which the threshold-plan refill countdown starts (75%). */
export function getRefillThresholdCount(limit: number): number {
  return Math.ceil(limit * QUOTA_REFILL_VISIBILITY_THRESHOLD);
}

/** 0..1 fraction of the plan quota consumed (clamped). */
export function getQuotaUsageFraction(messageCount: number, limit: number): number {
  if (limit <= 0) return 0;
  const used = Math.max(0, messageCount);
  return Math.min(1, used / limit);
}

/**
 * Whether the client should surface the refill countdown.
 */
export function shouldShowRefillTimer(
  messageCount: number,
  limit: number,
  isLimitReached = messageCount >= limit
): boolean {
  if (isLimitReached) return true;
  return getQuotaUsageFraction(messageCount, limit) >= QUOTA_REFILL_VISIBILITY_THRESHOLD;
}

// Free trial: 7 days of full Premium (Ultimate limits, all 8 personas),
// granted AUTOMATICALLY to new accounts, once ever. No auto-charge (payments
// are one-time Razorpay orders); expiry downgrades to free and the permanent
// `trialUsed` flag prevents another trial.
export const TRIAL_DAYS = 7;
export const TRIAL_MS = TRIAL_DAYS * 24 * 60 * 60 * 1000;
/** @deprecated names kept so existing imports/tests keep compiling. */
export const ULTIMATE_TRIAL_DAYS = TRIAL_DAYS;
export const ULTIMATE_TRIAL_MS = TRIAL_MS;
export const TRIAL_PLAN: PlanType = 'ultimate';

/** Default window (days) after signup during which a trial may be started. */
export const DEFAULT_TRIAL_ELIGIBILITY_WINDOW_DAYS = 7;

/**
 * Account-age window for trial eligibility, read per request so ops can
 * tune it without a restart.
 */
export function getTrialEligibilityWindowDays(): number {
  const raw = Number(process.env.TRIAL_ELIGIBILITY_WINDOW_DAYS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TRIAL_ELIGIBILITY_WINDOW_DAYS;
}

/** Keep the legacy catalog response shape for older clients. */
export function getPlanOptions() {
  return [{
    id: 'free',
    plan: 'free',
    tier: null,
    label: 'Free',
    description: 'Keep chatting on the house. No card, no commitment.',
    currency: 'INR',
    amountPaise: 0,
    amount: 0,
    period: null,
    messageLimit: PLAN_CONFIG.free.limit,
    refreshHours: PLAN_CONFIG.free.refreshMs / (60 * 60 * 1000),
    highlights: [`${PLAN_CONFIG.free.limit} messages every ${PLAN_CONFIG.free.refreshMs / (60 * 60 * 1000)} hours`, 'Sister & Brother'],
    recommended: false,
  }];
}
