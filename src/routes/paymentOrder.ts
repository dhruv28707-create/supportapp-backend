import { Response } from 'express';
import { db } from '../config/firebaseAdmin';
import { tierToPlan } from '../constants';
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
  readPersonaList,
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
  if (await isDeveloperAccount(uid, req.user!.developer)) {
    res.status(409).json({
      error: 'Developer accounts already have full access. No purchase needed.',
      code: 'developer_account',
    });
    return;
  }

  const body = (req.body || {}) as { tier?: unknown; personas?: unknown; plan?: unknown; period?: unknown };

  // Reject even mixed tier/persona requests before contacting Razorpay.
  if (body.tier !== undefined) {
    res.status(400).json({
      error: 'Bundle purchases have ended. Update SafeSpace to choose personalities.',
      code: 'update_required',
    });
    return;
  }

  let quote: Quote;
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
  const { tier, totalPaise: amount } = quote;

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
    // An empty selection denotes plan-wide access on a paid term. Replacing
    // it with a list would take away personalities the customer already owns.
    if (termRunning && readPersonaList(sub.personas).length === 0) {
      res.status(409).json({
        error: 'Your paid bundle is still active. Choose individual personalities after it expires.',
        code: 'plan_mismatch',
        currentPlan: runningPlan,
      });
      return;
    }
    if (termRunning && runningPlan !== quote.plan) {
      res.status(409).json({
        error: `You have an active ${runningPlan} subscription. Add personalities on the same plan, or wait until it ends to switch.`,
        code: 'plan_mismatch',
        currentPlan: runningPlan,
      });
      return;
    }
  } catch {
    res.status(503).json({ error: 'Could not confirm your current plan. Please try again.' });
    return;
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
      kind: 'personas',
      plan: quote.plan,
      period: quote.period,
      personas: quote.personas,
      lines: quote.lines,
    });

    logAppEvent({
      event: 'payment_order_created',
      route: '/api/payment-order',
      uid,
      status: 200,
      durationMs: Date.now() - startedAt,
      detail: { tier, orderId: order.id, amount: order.amount, personas: quote.personas },
    });

    res.json({
      orderId: order.id,
      amount: order.amount,
      currency: 'INR',
      personas: quote.personas,
      plan: quote.plan,
      period: quote.period,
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
