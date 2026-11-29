/**
 * DEFAULT per-persona price table, in PAISE (₹1 = 100 paise).
 *
 * !! PLACEHOLDER VALUES !!  These are illustrative only (Father ≈ ₹50/month
 * as in the design note; Stranger higher). Real prices must be supplied via
 * the PERSONA_PRICING_JSON env var (same shape as below) so they can change
 * without a code deploy. See src/config/pricing.ts for validation rules.
 *
 * Shape: PERSONALITY -> plan ('pro' | 'ultimate') -> period ('monthly' | 'yearly').
 */
export const DEFAULT_PRICING_PAISE = {
  Father: { pro: { monthly: 5000, yearly: 17500 }, ultimate: { monthly: 8000, yearly: 27500 } },
  Mother: { pro: { monthly: 5000, yearly: 17500 }, ultimate: { monthly: 8000, yearly: 27500 } },
  Brother: { pro: { monthly: 5000, yearly: 17500 }, ultimate: { monthly: 8000, yearly: 27500 } },
  Sister: { pro: { monthly: 5000, yearly: 17500 }, ultimate: { monthly: 8000, yearly: 27500 } },
  Guide: { pro: { monthly: 6000, yearly: 20000 }, ultimate: { monthly: 9000, yearly: 30000 } },
  Mentor: { pro: { monthly: 6000, yearly: 20000 }, ultimate: { monthly: 9000, yearly: 30000 } },
  'Best Friend': { pro: { monthly: 5000, yearly: 17500 }, ultimate: { monthly: 8000, yearly: 27500 } },
  Stranger: { pro: { monthly: 7500, yearly: 25000 }, ultimate: { monthly: 11000, yearly: 38000 } },
} as const;