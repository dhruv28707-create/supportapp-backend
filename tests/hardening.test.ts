import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import {
  primeAuth,
  authHeader,
  resetAll,
  mockDb,
  mockFetch,
  mockAuth,
  mockMessaging,
  mockAppCheck,
  jsonResponse,
  mockRazorpayPaymentsFetch,
  mockRazorpayOrdersCreate,
} from './setup';

const { createApp } = await import('../src/app');
const app = createApp();

beforeEach(() => {
  resetAll();
});

describe('privileged access and private responses', () => {
  const notify = () => request(app).post('/api/admin/notify').set(authHeader())
    .send({ title: 'Test', body: 'Fixture' });
  const admin = { uid: 'admin', email: 'piyush28707@gmail.com', email_verified: true,
    firebase: { sign_in_provider: 'google.com' } };

  it('requires a verified Google session for the reserved account', async () => {
    mockAuth.verifyIdToken.mockResolvedValueOnce({ ...admin, email_verified: false })
      .mockResolvedValueOnce({ ...admin, firebase: { sign_in_provider: 'password' } });
    expect((await notify()).status).toBe(401);
    expect((await notify()).status).toBe(401);
    expect(mockMessaging.send).not.toHaveBeenCalled();
  });

  it('limits manual broadcasts and keeps the sender out of developer data', async () => {
    mockAuth.verifyIdToken.mockResolvedValue(admin);
    for (let i = 0; i < 5; i++) expect((await notify()).status).toBe(200);
    expect((await notify()).status).toBe(429);
    expect(mockMessaging.send).toHaveBeenCalledTimes(5);
    const denied = await request(app).get('/api/developer/overview').set(authHeader());
    expect(denied.status).toBe(403);
    expect(denied.headers['cache-control']).toContain('no-store');
    expect(denied.headers['x-powered-by']).toBeUndefined();
  });

  it('only uses verified email addresses for developer grants', async () => {
    vi.stubEnv('DEVELOPER_EMAILS', 'dev@example.org');
    const user = { uid: 'u1', email: 'dev@example.org' };
    mockAuth.verifyIdToken.mockResolvedValue(user);
    const overview = () => request(app).get('/api/developer/overview').set(authHeader());
    expect((await overview()).status).toBe(403);
    mockAuth.verifyIdToken.mockResolvedValue({ ...user, email_verified: true });
    expect((await overview()).status).toBe(200);
  });

  it('rejects a consumed token when App Check consumption is enabled', async () => {
    vi.stubEnv('ENABLE_APP_CHECK', 'true');
    vi.stubEnv('APP_CHECK_CONSUME', 'true');
    primeAuth();
    mockAppCheck.verifyToken.mockResolvedValue({ alreadyConsumed: true });
    const res = await request(app).post('/api/auth/otp').set(authHeader())
      .set('x-firebase-appcheck', 'fixture').send({ message: 'hello', personality: 'Brother' });
    expect(res.body.code).toBe('app_check_invalid');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('payment-order throttle-first', () => {
  it('rejects when over budget WITHOUT calling Razorpay', async () => {
    primeAuth('u1');
    mockRazorpayOrdersCreate.mockResolvedValue({ id: 'order_x', amount: 4900, currency: 'INR' });
    // Exhaust 10/10min budget via the API itself.
    for (let i = 0; i < 10; i++) {
      await request(app).post('/api/payment-order').set(authHeader()).send({ personas: ['Father'], plan: 'pro', period: 'monthly' });
    }
    mockRazorpayOrdersCreate.mockClear();
    const res = await request(app).post('/api/payment-order').set(authHeader()).send({ personas: ['Father'], plan: 'pro', period: 'monthly' });
    expect(res.status).toBe(429);
    expect(mockRazorpayOrdersCreate).not.toHaveBeenCalled();
  });
});

describe('payment-order pending cap', () => {
  it('rejects at 5 pending orders without calling Razorpay', async () => {
    primeAuth('u1');
    for (let i = 0; i < 5; i++) {
      mockDb.collection('payments').doc(`p${i}`).set(
        { uid: 'u1', tier: 'pro_monthly', amount: 17900, status: 'pending' },
        { merge: false }
      );
    }

    const res = await request(app)
      .post('/api/payment-order')
      .set(authHeader())
      .send({ personas: ['Father'], plan: 'pro', period: 'monthly' });

    expect(res.status).toBe(429);
    expect(mockRazorpayOrdersCreate).not.toHaveBeenCalled();
  });

  it('does not count paid history against the pending cap', async () => {
    primeAuth('u1');
    for (let i = 0; i < 4; i++) {
      mockDb.collection('payments').doc(`pending${i}`).set(
        { uid: 'u1', tier: 'pro_monthly', amount: 17900, status: 'pending' },
        { merge: false }
      );
    }
    for (let i = 0; i < 10; i++) {
      mockDb.collection('payments').doc(`paid${i}`).set(
        { uid: 'u1', tier: 'pro_monthly', amount: 17900, status: 'paid' },
        { merge: false }
      );
    }
    mockRazorpayOrdersCreate.mockResolvedValue({ id: 'order_new', amount: 4900, currency: 'INR' });

    const res = await request(app)
      .post('/api/payment-order')
      .set(authHeader())
      .send({ personas: ['Father'], plan: 'pro', period: 'monthly' });

    expect(res.status).toBe(200);
    expect(mockRazorpayOrdersCreate).toHaveBeenCalledTimes(1);
  });
});

describe('grant is transactional + idempotent', () => {
  it('double-grant on the same order grants once (no expiry extension)', async () => {
    const { grantPlanAndMarkPaid } = await import('../src/services/subscriptionService');
    mockDb.collection('payments').doc('order_1').set(
      { uid: 'u1', tier: 'pro_monthly', amount: 17900, status: 'pending' },
      { merge: false }
    );
    const p1 = await grantPlanAndMarkPaid('u1', 'pro_monthly', 'order_1', 'pay_1');
    expect(p1).toBe('pro');
    const firstExpiry = (mockDb.get('subscriptions/u1') as { expiresAt: number }).expiresAt;
    const p2 = await grantPlanAndMarkPaid('u1', 'pro_monthly', 'order_1', 'pay_1');
    expect(p2).toBe('pro');
    const secondExpiry = (mockDb.get('subscriptions/u1') as { expiresAt: number }).expiresAt;
    expect(secondExpiry).toBe(firstExpiry);
  });

  it('rejects a different uid claiming a paid order', async () => {
    const { grantPlanAndMarkPaid } = await import('../src/services/subscriptionService');
    mockDb.collection('payments').doc('order_2').set(
      { uid: 'u1', tier: 'pro_monthly', amount: 17900, status: 'pending' },
      { merge: false }
    );
    await grantPlanAndMarkPaid('u1', 'pro_monthly', 'order_2', 'pay_1');
    await expect(grantPlanAndMarkPaid('u2', 'pro_monthly', 'order_2', 'pay_1')).rejects.toThrow(
      /different uid/
    );
  });

  it('clamps month-end expiry (Jan 31 +1mo -> Feb 28, not Mar)', async () => {
    const { computeExpiresAtMs } = await import('../src/services/subscriptionService');
    const jan31 = Date.UTC(2026, 0, 31, 12, 0, 0);
    const expiry = computeExpiresAtMs('pro_monthly', jan31)!;
    const d = new Date(expiry);
    expect(d.getUTCMonth()).toBe(1); // February
    expect(d.getUTCDate()).toBe(28);
  });
});

describe('webhook', () => {
  it('rejects missing/invalid signature without touching Razorpay', async () => {
    const noSig = await request(app).post('/api/webhooks/razorpay').send({ event: 'payment.captured' });
    expect(noSig.status).toBe(400);

    const rawBad = JSON.stringify({ event: 'payment.captured' });
    const badSig = await request(app)
      .post('/api/webhooks/razorpay')
      .set('x-razorpay-signature', 'deadbeef')
      .set('Content-Type', 'application/json')
      .send(Buffer.from(rawBad));
    // Raw-bytes HMAC path fails -> 400, before any Razorpay fetch.
    expect(badSig.status).toBe(400);
    expect(mockRazorpayPaymentsFetch).not.toHaveBeenCalled();
  });

  it('grants on valid signed payment.captured and is idempotent', async () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = 'wh_secret';
    mockDb.collection('payments').doc('order_w1').set(
      { uid: 'u1', tier: 'pro_monthly', amount: 17900, status: 'pending' },
      { merge: false }
    );
    mockRazorpayPaymentsFetch.mockResolvedValue({
      status: 'captured',
      order_id: 'order_w1',
      amount: 17900,
      currency: 'INR',
    });
    const body = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_w1', order_id: 'order_w1', amount: 17900 } } },
    });
    const sig = crypto.createHmac('sha256', 'wh_secret').update(body).digest('hex');

    const res = await request(app)
      .post('/api/webhooks/razorpay')
      .set('x-razorpay-signature', sig)
      .set('Content-Type', 'application/json')
      .send(body);
    expect(res.status).toBe(200);
    expect(mockDb.get('subscriptions/u1')).toMatchObject({ plan: 'pro' });

    const replay = await request(app)
      .post('/api/webhooks/razorpay')
      .set('x-razorpay-signature', sig)
      .set('Content-Type', 'application/json')
      .send(body);
    expect(replay.status).toBe(200);
    expect(replay.body.alreadyProcessed).toBe(true);
  });
});

describe('diagnose gate', () => {
  it('404s when disabled, reports models when enabled', async () => {
    const disabled = await request(app).get('/api/diagnose');
    expect(disabled.status).toBe(404);

    process.env.ENABLE_DIAGNOSE = 'true';
    process.env.PRIMARY_MODEL = 'custom/primary';
    vi.stubEnv('DIAGNOSE_ADMIN_TOKEN', 'diag-secret');
    const denied = await request(app).get('/api/diagnose');
    expect(denied.status).toBe(403);
    expect(denied.body.env).toBeUndefined();
    const enabled = await request(app).get('/api/diagnose').set('x-diagnose-token', 'diag-secret');
    expect(enabled.status).toBe(200);
    // Legacy model overrides must not silently select a paid fallback.
    expect(enabled.body.primaryProvider).toBe('groq');
    expect(enabled.body.primaryModel).toBe('qwen/qwen3.8-27b');
    expect(enabled.body.fallbackModel).toBe('openai/gpt-oss-20b');
    expect(enabled.body.secondFallbackModel).toBe('nvidia/nemotron-3.5-lightning:free');
  });

  it('requires the admin token for live probes', async () => {
    vi.stubEnv('ENABLE_DIAGNOSE', 'true');

    const noToken = await request(app).get('/api/diagnose?rzp=1');
    expect(noToken.status).toBe(403);
    expect(noToken.body.rzpTest).toMatchObject({ ok: false, error: 'Forbidden' });

    const wrongToken = await request(app)
      .get('/api/diagnose?rzp=1')
      .set('x-diagnose-token', 'wrong');
    expect(wrongToken.status).toBe(403);

    vi.stubEnv('DIAGNOSE_ADMIN_TOKEN', 'diag-secret');
    mockRazorpayOrdersCreate.mockResolvedValue({ id: 'order_diag', amount: 100, currency: 'INR' });
    const allowed = await request(app)
      .get('/api/diagnose?rzp=1')
      .set('x-diagnose-token', 'diag-secret');
    expect(allowed.status).toBe(200);
    expect(allowed.body.rzpTest).toMatchObject({ ok: true, orderId: 'order_diag' });

    const groqNoToken = await request(app).get('/api/diagnose?test=1');
    expect(groqNoToken.status).toBe(403);
  });
});

describe('account deletion TOCTOU', () => {
  it('blocks when a grant races in before the wipe', async () => {
    primeAuth('u1');
    // No sub at route-check time, then a paid grant lands before wipe.
    // Simulate by seeding an active sub (the re-check inside
    // deleteAccountData must see it and throw 409).
    mockDb.collection('subscriptions').doc('u1').set(
      { plan: 'pro', status: 'active', expiresAt: Date.now() + 86400000, messageCount: 0, lastResetAt: Date.now() },
      { merge: false }
    );
    const res = await request(app).delete('/api/account').set(authHeader());
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('active_subscription');
    // Sub was NOT wiped.
    expect(mockDb.get('subscriptions/u1')).toBeDefined();
  });
});

describe('account deletion wipes nested chat data', () => {
  it('removes users/{uid}/conversations/{id}/messages along with the profile', async () => {
    primeAuth('u2');
    mockDb.collection('users').doc('u2').set({ tier: 'free' }, { merge: false });
    mockDb.collection('users').doc('u2').collection('conversations').doc('c1').set({ title: 'hi' }, { merge: false });
    mockDb
      .collection('users').doc('u2').collection('conversations').doc('c1')
      .collection('messages').doc('m1').set({ text: 'secret' }, { merge: false });

    const res = await request(app).delete('/api/account').set(authHeader());
    expect(res.status).toBe(200);
    expect(mockDb.get('users/u2')).toBeUndefined();
    expect(mockDb.get('users/u2/conversations/c1')).toBeUndefined();
    expect(mockDb.get('users/u2/conversations/c1/messages/m1')).toBeUndefined();
  });
});

describe('CORS preflight allows AppCheck header', () => {
  it('OPTIONS returns the AppCheck header in allow-list', async () => {
    const res = await request(app).options('/api/chat').set('Origin', 'http://localhost:3000').set('Access-Control-Request-Method', 'POST');
    const allow = (res.headers['access-control-allow-headers'] || '') as string;
    expect(allow.toLowerCase()).toContain('x-firebase-appcheck');
  });
});

void mockFetch;
void jsonResponse;
void vi;
