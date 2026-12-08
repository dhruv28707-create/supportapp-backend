/**
 * Per-persona price table, in PAISE (₹1 = 100 paise).
 *
 * These are the live prices. To change them without a code deploy, set the
 * PERSONA_PRICING_JSON env var (same shape as below); when it is set it
 * overrides this file completely. See src/config/pricing.ts for validation
 * rules (all 8 personas, whole paise, minimum 100).
 *
 * Shape: PERSONALITY -> plan ('pro' | 'ultimate') -> period ('monthly' | 'yearly').
 *
 * Rupees (monthly pro/ultimate, yearly pro/ultimate):
 *   Father      49/59   499/599
 *   Mother      39/49   399/499
 *   Brother     39/49   399/499
 *   Sister      35/45   419/529
 *   Best Friend 29/37   349/444
 *   Mentor      19/33   227/393
 *   Guide       51/63   611/749
 *   Stranger    69/81   823/971
 */
export const DEFAULT_PRICING_PAISE = {
  Father: { pro: { monthly: 4900, yearly: 49900 }, ultimate: { monthly: 5900, yearly: 59900 } },
  Mother: { pro: { monthly: 3900, yearly: 39900 }, ultimate: { monthly: 4900, yearly: 49900 } },
  Brother: { pro: { monthly: 3900, yearly: 39900 }, ultimate: { monthly: 4900, yearly: 49900 } },
  Sister: { pro: { monthly: 3500, yearly: 41900 }, ultimate: { monthly: 4500, yearly: 52900 } },
  Guide: { pro: { monthly: 5100, yearly: 61100 }, ultimate: { monthly: 6300, yearly: 74900 } },
  Mentor: { pro: { monthly: 1900, yearly: 22700 }, ultimate: { monthly: 3300, yearly: 39300 } },
  'Best Friend': { pro: { monthly: 2900, yearly: 34900 }, ultimate: { monthly: 3700, yearly: 44400 } },
  Stranger: { pro: { monthly: 6900, yearly: 82300 }, ultimate: { monthly: 8100, yearly: 97100 } },
} as const;