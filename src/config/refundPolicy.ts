/**
 * Refund policy for persona purchases. Single source of truth: the backend
 * computes every refund amount from this file, and the app only displays what
 * GET /api/payment-refund returns, so the two can never disagree.
 *
 *  - within 1 hour of payment:   100% of what the user paid (a "full" refund)
 *  - within 12 hours:             50% ("half")
 *  - within 24 hours:             25% ("quarter")
 *  - after 24 hours:              no refund (the app hides the button)
 *
 * Each user gets at most MAX_FULL_REFUNDS_PER_USER full refunds, ever. Once
 * they are used up, a request that would have been full is paid at the next
 * tier (half) instead. Any refund, of any size, ends access to the personas
 * of that purchase.
 */

const HOUR_MS = 60 * 60 * 1000;

export type RefundLabel = 'full' | 'half' | 'quarter';

export interface RefundTier {
  /** Tier applies while the time since payment is <= this many ms. */
  maxMs: number;
  percent: number;
  label: RefundLabel;
}

export const REFUND_TIERS: readonly RefundTier[] = [
  { maxMs: 1 * HOUR_MS, percent: 100, label: 'full' },
  { maxMs: 12 * HOUR_MS, percent: 50, label: 'half' },
  { maxMs: 24 * HOUR_MS, percent: 25, label: 'quarter' },
];

/** No refund can be requested later than this after payment. */
export const REFUND_WINDOW_MS = REFUND_TIERS[REFUND_TIERS.length - 1].maxMs;

/** Lifetime cap on full (100%) refunds per user. */
export const MAX_FULL_REFUNDS_PER_USER = 3;

export interface RefundQuote {
  percent: number;
  label: RefundLabel;
  /** Amount that would be refunded, in paise (rounded down). */
  amountPaise: number;
  /** When the current tier ends and the next, smaller one begins (epoch ms). */
  tierEndsAt: number;
  /** When the refund option disappears entirely (epoch ms). */
  windowEndsAt: number;
  /** True when this would have been a full refund but the user's cap is used up. */
  fullRefundLimitReached: boolean;
}

/**
 * The refund a user would get for a payment made at `paidAtMs`, or null when
 * the 24-hour window has closed. Pure function: no I/O, easy to test.
 */
export function computeRefundQuote(
  paidAtMs: number,
  amountPaise: number,
  fullRefundsUsed: number,
  now: number = Date.now()
): RefundQuote | null {
  if (!Number.isFinite(paidAtMs) || !Number.isFinite(amountPaise) || amountPaise <= 0) return null;

  // A clock a little ahead of ours must not turn into a negative elapsed time.
  const elapsed = Math.max(0, now - paidAtMs);
  const windowEndsAt = paidAtMs + REFUND_WINDOW_MS;
  if (elapsed > REFUND_WINDOW_MS) return null;

  let index = REFUND_TIERS.findIndex((tier) => elapsed <= tier.maxMs);
  if (index === -1) return null;

  let fullRefundLimitReached = false;
  if (REFUND_TIERS[index].percent === 100 && fullRefundsUsed >= MAX_FULL_REFUNDS_PER_USER) {
    fullRefundLimitReached = true;
    index += 1; // fall through to the next tier; the last tier is never 100%
  }

  const tier = REFUND_TIERS[index];
  return {
    percent: tier.percent,
    label: tier.label,
    amountPaise: Math.floor((amountPaise * tier.percent) / 100),
    tierEndsAt: paidAtMs + tier.maxMs,
    windowEndsAt,
    fullRefundLimitReached,
  };
}

/** The policy as plain data, for the app to render. */
export function getRefundPolicy() {
  return {
    tiers: REFUND_TIERS.map((tier) => ({
      withinHours: tier.maxMs / HOUR_MS,
      percent: tier.percent,
      label: tier.label,
    })),
    windowHours: REFUND_WINDOW_MS / HOUR_MS,
    maxFullRefunds: MAX_FULL_REFUNDS_PER_USER,
    summary:
      'Refund within 1 hour: full refund. Within 12 hours: half refund. Within 24 hours: quarter refund. ' +
      `After 24 hours: no refund. Each user can receive at most ${MAX_FULL_REFUNDS_PER_USER} full refunds. ` +
      'Any refund ends access to the personalities you bought in that purchase.',
  };
}