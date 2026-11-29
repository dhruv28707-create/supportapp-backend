import { PERSONALITIES, PERSONALITY_ALIASES, PersonalityType } from '../constants';
import { DEFAULT_PRICING_PAISE } from './pricingDefaults';

export const PAID_PLANS = ['pro', 'ultimate'] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];

export const PERIODS = ['monthly', 'yearly'] as const;
export type Period = (typeof PERIODS)[number];

export type PricingMatrix = Record<PersonalityType, Record<PaidPlan, Record<Period, number>>>;

/** Bad client input (unknown persona, plan, period, empty selection...). */
export class PricingInputError extends Error {
  constructor(
    public readonly code:
      | 'invalid_personas'
      | 'invalid_plan'
      | 'invalid_period',
    message: string
  ) {
    super(message);
    this.name = 'PricingInputError';
  }
}

/** The price table is missing or malformed: fail closed, never guess a price. */
export class PricingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PricingConfigError';
  }
}

// Razorpay's minimum order is ₹1 (100 paise).
const MIN_ORDER_PAISE = 100;

function validateMatrix(raw: unknown, source: string): PricingMatrix {
  if (typeof raw !== 'object' || raw === null) {
    throw new PricingConfigError(`${source}: expected an object`);
  }
  const out = {} as PricingMatrix;
  for (const persona of PERSONALITIES) {
    const byPlan = (raw as Record<string, unknown>)[persona];
    if (typeof byPlan !== 'object' || byPlan === null) {
      throw new PricingConfigError(`${source}: missing prices for "${persona}"`);
    }
    const planOut = {} as Record<PaidPlan, Record<Period, number>>;
    for (const plan of PAID_PLANS) {
      const byPeriod = (byPlan as Record<string, unknown>)[plan];
      if (typeof byPeriod !== 'object' || byPeriod === null) {
        throw new PricingConfigError(`${source}: missing "${plan}" prices for "${persona}"`);
      }
      const periodOut = {} as Record<Period, number>;
      for (const period of PERIODS) {
        const value = (byPeriod as Record<string, unknown>)[period];
        if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_ORDER_PAISE) {
          throw new PricingConfigError(
            `${source}: ${persona}.${plan}.${period} must be an integer number of paise >= ${MIN_ORDER_PAISE}`
          );
        }
        periodOut[period] = value;
      }
      planOut[plan] = periodOut;
    }
    out[persona] = planOut;
  }
  return out;
}

/**
 * The live price table. PERSONA_PRICING_JSON (paise) wins when set; otherwise
 * the placeholder defaults are used. A set-but-invalid env value throws
 * PricingConfigError rather than silently falling back, so a typo can never
 * charge users the wrong amount. Read per call so ops can change it without
 * restarting a warm instance.
 */
export function getPricingMatrix(): PricingMatrix {
  const envValue = process.env.PERSONA_PRICING_JSON;
  if (envValue && envValue.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(envValue);
    } catch {
      throw new PricingConfigError('PERSONA_PRICING_JSON is not valid JSON');
    }
    return validateMatrix(parsed, 'PERSONA_PRICING_JSON');
  }
  return validateMatrix(DEFAULT_PRICING_PAISE, 'defaults');
}

export function isPaidPlan(value: unknown): value is PaidPlan {
  return typeof value === 'string' && (PAID_PLANS as readonly string[]).includes(value);
}

export function isPeriod(value: unknown): value is Period {
  return typeof value === 'string' && (PERIODS as readonly string[]).includes(value);
}

/**
 * Validates a client persona selection: a non-empty array of known persona
 * names (legacy alias 'BestFriend' accepted). Duplicates collapse; the
 * result is in canonical persona order so the same selection always produces
 * the same order record.
 */
export function normalizePersonaSelection(input: unknown): PersonalityType[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new PricingInputError('invalid_personas', 'Select at least one personality');
  }
  const picked = new Set<string>();
  for (const item of input) {
    if (typeof item !== 'string') {
      throw new PricingInputError('invalid_personas', 'Personalities must be strings');
    }
    const name = PERSONALITY_ALIASES[item] ?? item;
    if (!(PERSONALITIES as readonly string[]).includes(name)) {
      throw new PricingInputError('invalid_personas', `Unknown personality: ${String(item).slice(0, 40)}`);
    }
    picked.add(name);
  }
  return PERSONALITIES.filter((p) => picked.has(p));
}

export interface QuoteLine {
  personality: PersonalityType;
  amountPaise: number;
}

export interface Quote {
  plan: PaidPlan;
  period: Period;
  /** `${plan}_${period}` — the value stored as `tier` on the payment record. */
  tier: `${PaidPlan}_${Period}`;
  personas: PersonalityType[];
  lines: QuoteLine[];
  totalPaise: number;
  /** Rupees, for display only. Razorpay is always charged `totalPaise`. */
  total: number;
  currency: 'INR';
}

/**
 * The ONE place a subscription amount is computed. The order handler charges
 * `totalPaise` and the quote endpoint shows it, so what the user sees is what
 * Razorpay is asked to collect: the exact sum of the selected personas'
 * prices for the chosen plan and period.
 */
export function calculateQuote(personasInput: unknown, plan: unknown, period: unknown): Quote {
  if (!isPaidPlan(plan)) {
    throw new PricingInputError('invalid_plan', 'Plan must be "pro" or "ultimate"');
  }
  if (!isPeriod(period)) {
    throw new PricingInputError('invalid_period', 'Period must be "monthly" or "yearly"');
  }
  const personas = normalizePersonaSelection(personasInput);
  const matrix = getPricingMatrix();

  const lines: QuoteLine[] = personas.map((personality) => ({
    personality,
    amountPaise: matrix[personality][plan][period],
  }));
  const totalPaise = lines.reduce((sum, line) => sum + line.amountPaise, 0);

  return {
    plan,
    period,
    tier: `${plan}_${period}`,
    personas,
    lines,
    totalPaise,
    total: totalPaise / 100,
    currency: 'INR',
  };
}