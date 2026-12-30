import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { authAttemptHandler } from './services/authLimits';
import { otpHandler, requireEmailSession } from './routes/emailOtp';
import { checkApp } from './services/appCheckService';
import { authMiddleware as identify } from './middleware/authMiddleware';
import { requireAdultEligibility } from './middleware/adultEligibilityMiddleware';
import { getAgeEligibilityHandler, recordAgeEligibilityHandler } from './routes/ageEligibility';
import { getUserPlanHandler } from './routes/userPlan';
import { getUsageHandler } from './routes/usage';
import { chatSendHandler, prefetchChatPlan, stopChatHandler } from './routes/chatSend';
import { razorpayWebhookHandler } from './routes/razorpayWebhook';
import { paymentOrderHandler } from './routes/paymentOrder';
import { paymentVerifyHandler } from './routes/paymentVerify';
import { paymentCancelHandler } from './routes/paymentCancel';
import { paymentRefundHandler, refundOptionsHandler } from './routes/paymentRefund';
import { deleteAccountHandler } from './routes/accountDelete';
import { diagnoseHandler } from './routes/diagnose';
import { trialStartHandler } from './routes/trialStart';
import { plansHandler } from './routes/plans';
import { pricingCatalogHandler, pricingQuoteHandler } from './routes/pricing';
import { appConfigHandler } from './routes/appConfig';
import { developerRouter } from './routes/developer';
import { vercelLogDrainHandler } from './routes/vercelLogDrain';
import { MAX_RAW_BODY_BYTES as MAX_DRAIN_RAW_BODY_BYTES } from './routes/vercelLogDrain';
import { isOriginAllowed } from './config/cors';
import { db } from './config/firebaseAdmin';
import { dailyCheckinHandler } from './routes/dailyCheckin';
import { adminNotifyHandler } from './routes/adminNotify';

/**
 * Express app factory (tests drive these same routes via supertest;
 * index.ts only adds listen + shutdown).
 */
/**
 * Raw-body passthrough for the Vercel drain: `express.raw` either inflates
 * gzip bodies itself (breaking the HMAC-over-wire-bytes contract) or refuses
 * them (415), so this route reads the exact bytes off the socket instead —
 * capped, unbuffered beyond the limit, and content-encoding-agnostic. The
 * drain handler then verifies the HMAC over these true raw bytes and opens
 * gzip through its own size-capped streaming decompressor.
 */
function rawDrainBody(limitBytes: number) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > limitBytes) {
        settled = true;
        req.resume();
        res.status(413).json({ error: 'Payload too large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      req.body = Buffer.concat(chunks);
      next();
    });
  };
}

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    // Only public endpoints such as the version check may opt into caching.
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });

  // Reject disallowed browser origins up front, matching the Vercel wrapper
  // (enforceCors). The cors middleware alone only omits the response header,
  // which still serves the request.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && !isOriginAllowed(origin)) {
      res.status(403).json({ error: 'Origin not allowed' });
      return;
    }
    next();
  });

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        callback(null, isOriginAllowed(origin));
      },
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'x-razorpay-signature',
        'x-firebase-appcheck',
      ],
    })
  );

  app.post(
    '/api/webhooks/razorpay',
    express.raw({ type: 'application/json' }),
    razorpayWebhookHandler
  );

  // Vercel Log Drains receiver: raw wire bytes (HMAC must be computed over
  // what Vercel signed); gzip bodies are opened only by the route handler's
  // size-capped streaming gunzip, so a compression bomb never expands
  // unbounded anywhere in the chain.
  app.post('/api/logs/vercel', rawDrainBody(MAX_DRAIN_RAW_BODY_BYTES), vercelLogDrainHandler);

  app.use(express.json());

  app.get('/api/health', async (_req: Request, res: Response) => {
    try {
      await db.collection('__health').doc('check').get();
      res.json({ status: 'ok', service: 'supportapp-backend', firebase: 'connected' });
    } catch {
      res.status(503).json({ status: 'degraded', service: 'supportapp-backend', firebase: 'disconnected' });
    }
  });

  app.get('/api/diagnose', diagnoseHandler);

  app.get('/api/plans', plansHandler);

  // Per-persona pricing: public catalog + the exact amount for a selection.
  app.get('/api/pricing', pricingCatalogHandler);
  app.post('/api/pricing/quote', pricingQuoteHandler);

  // Prepare the 6 PM IST check-in before the delivery window.
  app.get('/api/cron/daily-checkin', dailyCheckinHandler);

  // Public: min/latest app build numbers for the in-app update popup.
  app.get('/api/app-config', appConfigHandler);

  app.post('/api/auth/attempt', checkApp(false), authAttemptHandler);
  app.post('/api/auth/otp', identify, checkApp(true), otpHandler);
  const authMiddleware = [identify, checkApp(false), requireEmailSession];

  // Read-only developer/admin API. Every route inside is gated by
  // requireDeveloper (signed claim / env allowlist / protected Firestore flag).
  app.use('/api/developer', authMiddleware, developerRouter);

  app.post('/api/admin/notify', authMiddleware, adminNotifyHandler);

  // This pair intentionally stays outside the adult gate so a signed-in
  // existing user can submit their date of birth exactly once.
  app.get('/api/user/age', authMiddleware, getAgeEligibilityHandler);
  app.post('/api/user/age', authMiddleware, recordAgeEligibilityHandler);

  app.get('/api/user/plan', authMiddleware, requireAdultEligibility, getUserPlanHandler);
  // /api/user/plan is legacy compat; new clients use /api/user/usage.
  app.get('/api/user/usage', authMiddleware, requireAdultEligibility, getUsageHandler);

  app.post(['/api/chat', '/api/chat/send'], authMiddleware, prefetchChatPlan, requireAdultEligibility, chatSendHandler);
  app.post('/api/chat/stop', authMiddleware, requireAdultEligibility, stopChatHandler);

  app.post('/api/trial/start', authMiddleware, requireAdultEligibility, trialStartHandler);

  app.post('/api/payment-order', authMiddleware, requireAdultEligibility, paymentOrderHandler);
  app.post('/api/payment-verify', authMiddleware, requireAdultEligibility, paymentVerifyHandler);
  app.post('/api/payment-cancel', authMiddleware, requireAdultEligibility, paymentCancelHandler);
  // Refund button: what is refundable now (GET) and the refund itself (POST).
  app.get('/api/payment-refund', authMiddleware, requireAdultEligibility, refundOptionsHandler);
  app.post('/api/payment-refund', authMiddleware, requireAdultEligibility, paymentRefundHandler);

  app.delete('/api/account', authMiddleware, deleteAccountHandler);

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    // Parser errors can contain the original request body, including chat text.
    const type = (err as { type?: string } | null)?.type;
    if (type === 'entity.parse.failed' || type === 'entity.too.large') {
      res.status(type === 'entity.too.large' ? 413 : 400).json({ error: 'Invalid request body' });
      return;
    }
    console.error('Unhandled API error');
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

const app = createApp();
export default app;
