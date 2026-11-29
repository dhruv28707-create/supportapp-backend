import { Response } from 'express';
import { db } from '../config/firebaseAdmin';
import { TIER_PRICES, Tier, areLegacyTiersEnabled, tierToPlan } from '../constants';
import {
  PricingConfigError,
  PricingInputError,
  Quote,
  calculateQuote,
} from '../config/pricing';
import { AuthenticatedRequest } from '../middleware/authMiddleware';
import { consumeRateLimit, RateLimitExceededError } from '../services/rateLimitService';
import { enforceOrderIpThrottle } from '../services/chatClientThrottle';
import { extractClientIp } from '../utils/request';
import { razorpay } from '../services/razorpayClient';
import {
  PAYMENTS_COLLECTION,
  SUBSCRIPTIONS_COLLECTION,
  normalizeStatus,
} from '../services/subscriptionService';
import { isDeveloperAccount } from '../services/developerService';
import { logAppEvent, writeAppLog } from '../services/logService';

const ORDER_RATE_LIMIT_MAX = 10;
const ORDER_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

// Unpaid orders pile up if a client mints orders without checking out.
// Cap them per user so one account can't flood the collection (or Razorpay)
// with orphan orders.
const MAX_PENDING_ORDERS = 5;

export async function paymentOrderHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  // uid comes from the verified Firebase token — never from the request body.
  const uid = req.user!.uid;

  // Developer accounts already have every plan; never create a real charge.
  if (await isDeveloperAccount(uid, req.user!.email, req.user!.developer)) {
    res.status(409).json({
      error: 'Developer accounts already have full access. No purchase needed.',
      code: 'developer_account',
    });
    return;
  }

  const body = (req.body || {}) as { tier?: unknown; personas?: unknown; plan?: unknown; period?: unknown };

  // New flow: { personas, plan, period }. The amount is computed here from the
  // server price table (sum of the selected personas) — never from the client.
  // Legacy flow: { tier } (all-persona bundles), until LEGACY_TIERS_ENABLED=false.
  let quote: Quote | null = null;
  let tier: string;
  let amount: number;

  if (body.personas !== undefined) {
    try {
      quote = calculateQuote(body.personas, body.plan, body.period);
    } catch (error) {
      if (error instanceof PricingInputError) {
        res.status(400).json({ error: error.message, code: error.code });
        return;
      }
      if (error instanceof PricingConfigError) {
        console.error('[payment-order] Price table misconfigured:', error.message);
        res.status(503).json({ error: 'Pricing is temporarily unavailable', code: 'pricing_misconfigured' });
        return;
      }
      throw error;
    }
    tier = quote.tier;
    amount = quote.totalPaise;
  } else {
    if (typeof body.tier !== 'string' || !(TIER_PRICES as Record<string, number>)[body.tier]) {
      res.status(400).json({ error: 'Invalid tier' });
      return;
    }
    if (!areLegacyTiersEnabled()) {
      res.status(400).json({
        error: 'Please update the app to subscribe.',
        code: 'update_required',
      });
      return;
    }
    tier = body.tier;
    amount = TIER_PRICES[tier as Tier];
  }

  const startedAt = Date.now();

  // Throttle first, before touching Razorpay — otherwise a script can mint
  // unlimited orders plus orphan pending docs.
  try {
    await consumeRateLimit(
      `payment-order:${uid}`,
      ORDER_RATE_LIMIT_MAX,
      ORDER_RATE_LIMIT_WINDOW_MS
    );
  } catch (error) {
    if (error instanceof RateLimitExceededError) {
      res.status(429).json({ error: 'Too many requests, try again later' });
      return;
    }
    console.error('[payment-order] Rate limit check failed (allowing request):', error);
  }

  // Per-IP cap: per-uid limits alone can't stop order minting across fresh
  // accounts from one address.
  const ip = extractClientIp(req);
  if (ip) {
    try {
      await enforceOrderIpThrottle(ip);
    } catch (error) {
      if (error instanceof RateLimitExceededError) {
        res.status(429).json({ error: 'Too many requests, try again later' });
        return;
      }
      console.error('[payment-order] IP throttle check failed (allowing request):', error);
    }
  }

  // Pending-order cap: finish or abandon existing orders before minting more.
  // Query only pending rows and stop at the cap — scanning every payment the
  // user ever made would get slower for every order as history grows.
  try {
    const pending = await db
      .collection(PAYMENTS_COLLECTION)
      .where('uid', '==', uid)
      .where('status', '==', 'pending')
      .limit(MAX_PENDING_ORDERS)
      .get();
    if (pending.size >= MAX_PENDING_ORDERS) {
      res.status(429).json({ error: 'Too many pending orders. Complete or wait before creating another.' });
      return;
    }
  } catch (error) {
    console.error('[payment-order] Pending-order check failed (allowing request):', error);
  }

  // Adding personas to a running paid term keeps that term's plan: buying
  // Pro personas on top of Ultimate (or the reverse) would silently change
  // what the user already paid for.
  if (quote) {
    try {
      const subSnap = await db.collection(SUBSCRIPTIONS_COLLECTION).doc(uid).get();
      const sub = subSnap.exists ? subSnap.data() || {} : {};
      const runningPlan = tierToPlan(`${String(sub.plan)}_monthly`);
      const termRunning =
        runningPlan !== null &&
        normalizeStatus(sub.status) === 'active' &&
        sub.isTrial !== true &&
        typeof sub.expiresAt === 'number' &&
        sub.expiresAt > Date.now();
      if (termRunning && runningPlan !== quote.plan) {
        res.status(409).json({
          error: `You have an active ${runningPlan} subscription. Add personalities on the same plan, or wait until it ends to switch.`,
          code: 'plan_mismatch',
          currentPlan: runningPlan,
        });
        return;
      }
    } catch (error) {
      console.error('[payment-order] Active-term check failed (allowing request):', error);
    }
  }

  try {
    const order = await razorpay.orders.create({
      amount,
      currency: 'INR', // fixed — no client-supplied currency
      receipt: `r_${uid.slice(0, 8)}_${Date.now()}`,
    });
    console.log(
      `[payment-order] Razorpay order created in ${Date.now() - startedAt}ms (uid=${uid.slice(0, 8)})`
    );

    // The stored amount is what verify/webhook later compare the captured
    // payment against, so charge and record can never drift apart.
    await db.collection(PAYMENTS_COLLECTION).doc(order.id).set({
      uid,
      tier,
      amount: order.amount,
      currency: 'INR',
      status: 'pending',
      createdAt: new Date(),
      ...(quote
        ? {
            kind: 'personas',
            plan: quote.plan,
            period: quote.period,
            personas: quote.personas,
            lines: quote.lines,
          }
        : {}),
    });

    logAppEvent({
      event: 'payment_order_created',
      route: '/api/payment-order',
      uid,
      status: 200,
      durationMs: Date.now() - startedAt,
      detail: { tier, orderId: order.id, amount: order.amount, personas: quote?.personas },
    });

    res.json({
      orderId: order.id,
      amount: order.amount,
      currency: 'INR',
      ...(quote ? { personas: quote.personas, plan: quote.plan, period: quote.period } : {}),
      // Public checkout key (never the secret).
      keyId: process.env.RAZORPAY_KEY_ID,
    });
  } catch (error) {
    if (error instanceof RateLimitExceededError) {
      res.status(429).json({ error: 'Too many requests, try again later' });
      return;
    }
    // The SDK throws plain objects on API errors and TypeErrors on timeouts,
    // so log every field available.
    const err = error as {
      message?: string;
      code?: string;
      statusCode?: number;
      error?: { code?: string; description?: string };
    };
    console.error('Payment order error:', {
      message: err.message ?? null,
      code: err.code ?? null,
      statusCode: err.statusCode ?? null,
      rzpCode: err.error?.code ?? null,
      rzpDescription: err.error?.description ?? null,
      raw: String(error),
      elapsedMs: Date.now() - startedAt,
    });
    await writeAppLog({
      event: 'payment_order_failed',
      level: 'error',
      route: '/api/payment-order',
      uid,
      status: 500,
      durationMs: Date.now() - startedAt,
      detail: {
        tier,
        message: err.message ?? null,
        code: err.code ?? null,
        statusCode: err.statusCode ?? null,
        rzpCode: err.error?.code ?? null,
      },
    });
    res.status(500).json({ error: 'Failed to create order' });
  }
}