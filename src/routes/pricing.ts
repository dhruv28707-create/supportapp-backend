import { Request, Response } from 'express';
import { PERSONALITIES, PLAN_CONFIG, TRIAL_DAYS, FREE_PERSONALITIES, getRefillThresholdCount } from '../constants';
import {
  PAID_PLANS,
  PERIODS,
  PricingConfigError,
  PricingInputError,
  calculateQuote,
  getPricingMatrix,
} from '../config/pricing';

function sendPricingError(res: Response, error: unknown): void {
  if (error instanceof PricingInputError) {
    res.status(400).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof PricingConfigError) {
    console.error('[pricing] Price table misconfigured:', error.message);
    res.status(503).json({ error: 'Pricing is temporarily unavailable', code: 'pricing_misconfigured' });
    return;
  }
  console.error('[pricing] Unexpected error:', error);
  res.status(500).json({ error: 'Internal server error' });
}

/**
 * GET /api/pricing — public catalog for the personality picker: every
 * persona's price per plan and period, plus what each plan includes.
 */
export async function pricingCatalogHandler(_req: Request, res: Response): Promise<void> {
  try {
    const matrix = getPricingMatrix();
    res.json({
      currency: 'INR',
      trial: { days: TRIAL_DAYS, automatic: true },
      periods: PERIODS,
      plans: PAID_PLANS.map((plan) => ({
        id: plan,
        messageLimit: PLAN_CONFIG[plan].limit,
        refreshHours: PLAN_CONFIG[plan].refreshMs / (60 * 60 * 1000),
        refillThresholdMessages: getRefillThresholdCount(PLAN_CONFIG[plan].limit),
      })),
      freePersonalities: FREE_PERSONALITIES,
      personalities: PERSONALITIES.map((personality) => ({
        id: personality,
        prices: Object.fromEntries(
          PAID_PLANS.map((plan) => [
            plan,
            Object.fromEntries(
              PERIODS.map((period) => [
                period,
                { amountPaise: matrix[personality][plan][period], amount: matrix[personality][plan][period] / 100 },
              ])
            ),
          ])
        ),
      })),
    });
  } catch (error) {
    sendPricingError(res, error);
  }
}

/**
 * POST /api/pricing/quote { personas, plan, period } — the exact amount
 * POST /api/payment-order will charge for that selection. The app shows this
 * number instead of summing prices itself, so the two can never disagree.
 */
export async function pricingQuoteHandler(req: Request, res: Response): Promise<void> {
  try {
    const { personas, plan, period } = (req.body || {}) as Record<string, unknown>;
    res.json(calculateQuote(personas, plan, period));
  } catch (error) {
    sendPricingError(res, error);
  }
}