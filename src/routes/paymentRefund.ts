import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/authMiddleware';
import { consumeRateLimit, RateLimitExceededError } from '../services/rateLimitService';
import { getRefundPolicy, MAX_FULL_REFUNDS_PER_USER } from '../config/refundPolicy';
import { RefundError, listRefundableOrders, requestRefund } from '../services/refundService';
import { logAppEvent } from '../services/logService';

const RATE_LIMIT_MAX = 6;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

/**
 * GET /api/payment-refund — what the refund button needs.
 * `orders` lists purchases that can still be refunded right now, each with the
 * exact amount the user would get. An empty list means "hide the button":
 * the user has no purchase, or every purchase is past the 24-hour window or
 * already refunded. The policy text comes along so the app never hardcodes it.
 */
export async function refundOptionsHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const uid = req.user!.uid;
  try {
    const { orders, fullRefundsUsed } = await listRefundableOrders(uid, req.user!.email);
    res.json({
      canRefund: orders.length > 0,
      orders,
      fullRefundsUsed,
      fullRefundsRemaining: Math.max(0, MAX_FULL_REFUNDS_PER_USER - fullRefundsUsed),
      policy: getRefundPolicy(),
    });
  } catch (error) {
    console.error(`[payment-refund] Options failed uid=${uid.slice(0, 8)}:`, error);
    res.status(500).json({ error: 'Failed to load refund options' });
  }
}

/**
 * POST /api/payment-refund { orderId } — refunds that purchase per the policy
 * and locks the personas it bought. uid comes from the verified token; the
 * amount is always computed here, never taken from the client.
 */
export async function paymentRefundHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const uid = req.user!.uid;
  const startedAt = Date.now();

  const orderId = (req.body as { orderId?: unknown } | undefined)?.orderId;
  if (typeof orderId !== 'string' || orderId.length === 0 || orderId.length > 100 || orderId.includes('/')) {
    res.status(400).json({ error: 'orderId is required', code: 'invalid_order' });
    return;
  }

  try {
    await consumeRateLimit(`payment-refund:${uid}`, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS);
  } catch (error) {
    if (error instanceof RateLimitExceededError) {
      res.status(429).json({ error: 'Too many requests, try again later' });
      return;
    }
    console.error(`[payment-refund] Rate limit check failed (allowing request) uid=${uid.slice(0, 8)}:`, error);
  }

  try {
    const result = await requestRefund(uid, req.user!.email, orderId);
    logAppEvent({
      event: 'payment_refunded',
      route: '/api/payment-refund',
      uid,
      status: 200,
      durationMs: Date.now() - startedAt,
      detail: {
        orderId,
        percent: result.percent,
        refundedAmountPaise: result.refundedAmountPaise,
        personas: result.personas,
      },
    });
    res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof RefundError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    console.error(`[payment-refund] Unexpected failure uid=${uid.slice(0, 8)}:`, error);
    res.status(500).json({ error: 'Failed to process refund' });
  }
}