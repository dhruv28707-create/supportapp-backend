import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import {
  primeAuth,
  authHeader,
  resetAll,
  mockDb,
  mockAuth,
  mockFetch,
  jsonResponse,
  mockRazorpayOrdersCreate,
  mockRazorpayPaymentsFetch,
} from './setup';
import { calculateQuote } from '../src/config/pricing';
import { consumeMessage, getPlanState } from '../src/services/messageService';

const { createApp } = await import('../src/app');
const app = createApp();

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function freshAccount(): void {
  mockAuth.getUser.mockResolvedValue({
    uid: 'u1',
    metadata: { creationTime: new Date().toISOString() },
  });
}

function seedSub(data: Record<string, unknown>): void {
  mockDb.collection('subscriptions').doc('u1').set(data, { merge: false });
}

function chat(personality: string) {
  return request(app).post('/api/chat').set(authHeader()).send({ message: 'hi', personality });
}

beforeEach(() => {
  resetAll();
  delete process.env.PERSONA_PRICING_JSON;
  delete process.env.LEGACY_TIERS_ENABLED;
});
afterEach(() => {
  delete process.env.PERSONA_PRICING_JSON;
  delete process.env.LEGACY_TIERS_ENABLED;
});

describe('automatic 7-day trial', () => {
  it('starts by itself for a new account, with no CTA call', async () => {
    primeAuth('u1');
    freshAccount();

    const res = await request(app).get('/api/user/plan').set(authHeader());

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      plan: 'ultimate',
      isTrial: true,
      trialDaysRemaining: 7,
      trialAvailable: false,
      messagesTotal: 200,
    });
    expect(res.body.accessiblePersonas).toHaveLength(8);
    const sub = mockDb.get('subscriptions/u1')!;
    expect(sub.trialUsed).toBe(true);
    expect(Number(sub.trialEndsAt) - Date.now()).toBeGreaterThan(7 * DAY - 60000);
  });

  it('does not restart or extend on later calls', async () => {
    primeAuth('u1');
    freshAccount();
    await request(app).get('/api/user/plan').set(authHeader());
    const first = Number(mockDb.get('subscriptions/u1')!.trialEndsAt);
    await request(app).get('/api/user/usage').set(authHeader());
    await request(app).get('/api/user/plan').set(authHeader());
    expect(Number(mockDb.get('subscriptions/u1')!.trialEndsAt)).toBe(first);
  });

  it('lets a brand-new account chat with a premium persona before any plan fetch', async () => {
    primeAuth('u1');
    freshAccount();
    mockFetch.mockResolvedValue(jsonResponse({ choices: [{ message: { content: 'hey' } }] }));
    expect((await chat('Stranger')).status).toBe(200);
  });

  it('gives nothing to an established account', async () => {
    primeAuth('u1');
    const res = await request(app).get('/api/user/plan').set(authHeader());
    expect(res.body).toMatchObject({ plan: 'free', isTrial: false });
  });

  it('downgrades to free when the 7 days end', async () => {
    primeAuth('u1');
    seedSub({
      plan: 'ultimate', isTrial: true, trialUsed: true, status: 'active',
      trialEndsAt: Date.now() - 1000, expiresAt: Date.now() - 1000,
      messageCount: 3, lastResetAt: Date.now() - 8 * DAY,
    });
    const res = await request(app).get('/api/user/plan').set(authHeader());
    expect(res.body).toMatchObject({ plan: 'free', isTrial: false, trialUsed: true });
    expect(res.body.accessiblePersonas).not.toContain('Stranger');
  });
});

describe('per-persona pricing', () => {
  it('sums exactly the selected personas for the chosen plan and period', () => {
    const q = calculateQuote(['Mentor', 'Father', 'Father'], 'pro', 'monthly');
    expect(q.personas).toEqual(['Father', 'Mentor']); // deduped, canonical order
    expect(q.totalPaise).toBe(q.lines.reduce((s, l) => s + l.amountPaise, 0));
    expect(q.tier).toBe('pro_monthly');
  });

  it('uses the configured price table, not hardcoded numbers', () => {
    const table: Record<string, unknown> = {};
    for (const p of ['Father','Mother','Brother','Sister','Guide','Mentor','Best Friend','Stranger']) {
      table[p] = { pro: { monthly: 1000, yearly: 2000 }, ultimate: { monthly: 3000, yearly: 4000 } };
    }
    (table.Stranger as { ultimate: { yearly: number } }).ultimate.yearly = 9900;
    process.env.PERSONA_PRICING_JSON = JSON.stringify(table);
    expect(calculateQuote(['Father', 'Stranger'], 'ultimate', 'yearly').totalPaise).toBe(4000 + 9900);
    expect(calculateQuote(['Father', 'Mother', 'Guide'], 'pro', 'monthly').totalPaise).toBe(3000);
  });

  it('quotes all eight personas', () => {
    const all = ['Father','Mother','Brother','Sister','Guide','Mentor','Best Friend','Stranger'];
    expect(calculateQuote(all, 'ultimate', 'yearly').lines).toHaveLength(8);
  });

  it('POST /api/pricing/quote rejects bad input', async () => {
    const base = { personas: ['Father'], plan: 'pro', period: 'monthly' };
    for (const bad of [
      { ...base, personas: [] },
      { ...base, personas: ['Husband'] },
      { ...base, plan: 'free' },
      { ...base, period: 'weekly' },
    ]) {
      const res = await request(app).post('/api/pricing/quote').send(bad);
      expect(res.status).toBe(400);
    }
    expect((await request(app).post('/api/pricing/quote').send(base)).status).toBe(200);
  });

  it('fails closed (503) when the configured price table is invalid', async () => {
    process.env.PERSONA_PRICING_JSON = '{"Father":{}}';
    const res = await request(app).post('/api/pricing/quote').send({ personas: ['Father'], plan: 'pro', period: 'monthly' });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('pricing_misconfigured');
    expect((await request(app).get('/api/pricing')).status).toBe(503);
  });

  it('GET /api/pricing lists every persona with all four prices', async () => {
    const res = await request(app).get('/api/pricing');
    expect(res.status).toBe(200);
    expect(res.body.personalities).toHaveLength(8);
    expect(res.body.personalities[0].prices.ultimate.yearly.amountPaise).toEqual(expect.any(Number));
    expect(res.body.trial).toEqual({ days: 7, automatic: true });
  });
});

describe('buying personas', () => {
  async function order(body: unknown, orderId = 'order_1') {
    mockRazorpayOrdersCreate.mockImplementation(async (o: { amount: number }) => ({ id: orderId, amount: o.amount, currency: 'INR' }));
    return request(app).post('/api/payment-order').set(authHeader()).send(body as object);
  }
  async function pay(orderId = 'order_1') {
    process.env.RAZORPAY_KEY_SECRET = 'test_secret';
    const amount = Number(mockDb.get(`payments/${orderId}`)!.amount);
    mockRazorpayPaymentsFetch.mockResolvedValue({ status: 'captured', order_id: orderId, amount, currency: 'INR' });
    const sig = crypto.createHmac('sha256', 'test_secret').update(`${orderId}|pay_1`).digest('hex');
    return request(app).post('/api/payment-verify').set(authHeader())
      .send({ razorpay_order_id: orderId, razorpay_payment_id: 'pay_1', razorpay_signature: sig });
  }

  it('charges exactly the quoted total, ignoring any client amount', async () => {
    primeAuth('u1');
    const quote = calculateQuote(['Father', 'Guide'], 'pro', 'yearly');
    const res = await order({ personas: ['Guide', 'Father'], plan: 'pro', period: 'yearly', amount: 1 });
    expect(res.status).toBe(200);
    expect(res.body.amount).toBe(quote.totalPaise);
    expect(mockRazorpayOrdersCreate.mock.calls[0][0].amount).toBe(quote.totalPaise);
    expect(mockDb.get('payments/order_1')).toMatchObject({
      tier: 'pro_yearly', personas: ['Father', 'Guide'], amount: quote.totalPaise, status: 'pending',
    });
  });

  it('grants only the bought personas after payment', async () => {
    primeAuth('u1');
    mockFetch.mockResolvedValue(jsonResponse({ choices: [{ message: { content: 'hey' } }] }));
    await order({ personas: ['Guide'], plan: 'pro', period: 'monthly' });
    const verified = await pay();
    expect(verified.status).toBe(200);
    expect(verified.body.personas).toEqual(['Guide']);
    expect(mockDb.get('subscriptions/u1')).toMatchObject({ plan: 'pro', period: 'monthly', personas: ['Guide'] });

    expect((await chat('Guide')).status).toBe(200);        // bought
    expect((await chat('Brother')).status).toBe(200);      // free persona
    expect((await chat('Father')).status).toBe(403);       // no longer free
    const locked = await chat('Stranger');                 // not bought
    expect(locked.status).toBe(403);
    expect(locked.body.code).toBe('persona_locked');
    expect((await chat('Mentor')).status).toBe(403);       // legacy Pro bundle no longer applies
  });

  it('adds personas to a running term without dropping earlier ones', async () => {
    primeAuth('u1');
    await order({ personas: ['Guide'], plan: 'pro', period: 'monthly' }, 'order_1');
    await pay('order_1');
    await order({ personas: ['Mentor'], plan: 'pro', period: 'monthly' }, 'order_2');
    await pay('order_2');
    expect(mockDb.get('subscriptions/u1')!.personas).toEqual(['Guide', 'Mentor']);
  });

  it('refuses a plan switch while another paid term is running', async () => {
    primeAuth('u1');
    seedSub({ plan: 'ultimate', status: 'active', personas: ['Guide'], period: 'monthly',
      expiresAt: Date.now() + 10 * DAY, messageCount: 0, lastResetAt: Date.now() });
    const res = await order({ personas: ['Mentor'], plan: 'pro', period: 'monthly' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('plan_mismatch');
  });

  it('rejects invalid selections', async () => {
    primeAuth('u1');
    expect((await order({ personas: [], plan: 'pro', period: 'monthly' })).status).toBe(400);
    expect((await order({ personas: ['Father'], plan: 'gold', period: 'monthly' })).status).toBe(400);
  });

  it.each(['pro_monthly', 'pro_yearly', 'ultimate_monthly', 'ultimate_yearly'])(
    'rejects retired %s even with the old flag and a mixed request', async tier => {
      primeAuth('u1');
      process.env.LEGACY_TIERS_ENABLED = 'true';
      for (const body of [{ tier }, { tier, personas: ['Father'], plan: 'pro', period: 'monthly' }]) {
        const response = await order(body);
        expect(response.status).toBe(400);
        expect(response.body.code).toBe('update_required');
      }
      expect(mockRazorpayOrdersCreate).not.toHaveBeenCalled();
      expect(mockDb.paths().filter(p => p.startsWith('payments/'))).toEqual([]);
    }
  );

  it.each(['pro', 'ultimate'])('preserves active %s bundle access and expiry until it ends', async plan => {
    primeAuth('u1');
    const sub = { plan, status: 'active', personas: [], expiresAt: Date.now() + DAY, messageCount: 3, lastResetAt: Date.now() };
    seedSub(sub);
    const selection = { personas: ['Guide'], plan, period: 'monthly' };
    expect((await order(selection)).status).toBe(409);
    expect(mockRazorpayOrdersCreate).not.toHaveBeenCalled();
    expect(mockDb.get('subscriptions/u1')).toMatchObject(sub);
    seedSub({ ...sub, expiresAt: Date.now() - 1000 });
    expect((await order(selection)).status).toBe(200);
  });

  it('clears bought personas when the term expires', async () => {
    primeAuth('u1');
    seedSub({ plan: 'pro', status: 'active', personas: ['Guide'], period: 'monthly',
      expiresAt: Date.now() - 1000, messageCount: 5, lastResetAt: Date.now() });
    const res = await request(app).get('/api/user/plan').set(authHeader());
    expect(res.body).toMatchObject({ plan: 'free', subscribedPersonas: [] });
    expect(mockDb.get('subscriptions/u1')!.personas).toEqual([]);
  });

  it('keeps legacy plan-wide buyers on what they paid for', async () => {
    primeAuth('u1');
    mockFetch.mockResolvedValue(jsonResponse({ choices: [{ message: { content: 'hey' } }] }));
    seedSub({ plan: 'pro', status: 'active', expiresAt: Date.now() + 10 * DAY, messageCount: 0, lastResetAt: Date.now() });
    expect((await chat('Mentor')).status).toBe(200);
    expect((await chat('Stranger')).status).toBe(403);
  });
});

describe('Pro / Ultimate allowance and renewal timer', () => {
  it('Pro: no timer below 75, timer starts on the 75th message, renews 3h later', async () => {
    seedSub({ plan: 'pro', status: 'active', personas: ['Guide'], period: 'monthly',
      expiresAt: Date.now() + 10 * DAY, messageCount: 73, lastResetAt: Date.now() });

    await consumeMessage('u1');                    // 74
    expect(mockDb.get('subscriptions/u1')!.refillStartedAt).toBeNull();
    await consumeMessage('u1');                    // 75
    const started = Number(mockDb.get('subscriptions/u1')!.refillStartedAt);
    expect(started).toBeGreaterThan(Date.now() - 5000);

    await consumeMessage('u1');                    // 76 — countdown must NOT restart
    expect(Number(mockDb.get('subscriptions/u1')!.refillStartedAt)).toBe(started);

    mockDb.collection('subscriptions').doc('u1').set({ refillStartedAt: Date.now() - 3 * HOUR + 60000 }, { merge: true });
    expect((await getPlanState('u1')).messageCount).toBe(76);   // 1 min early: still used
    mockDb.collection('subscriptions').doc('u1').set({ refillStartedAt: Date.now() - 3 * HOUR - 1000 }, { merge: true });
    const renewed = await getPlanState('u1');
    expect(renewed.messageCount).toBe(0);
    expect(renewed.refillStartedAt).toBeNull();
  });

  it('Ultimate renews after 2 hours, and the 200-message cap is hard', async () => {
    seedSub({ plan: 'ultimate', status: 'active', personas: ['Guide'], period: 'monthly',
      expiresAt: Date.now() + 10 * DAY, messageCount: 199, lastResetAt: Date.now() });
    await consumeMessage('u1');                    // 200
    await expect(consumeMessage('u1')).rejects.toMatchObject({ name: 'LimitReachedError' });
    const started = Number(mockDb.get('subscriptions/u1')!.refillStartedAt);
    expect(started).toBeGreaterThan(0);

    mockDb.collection('subscriptions').doc('u1').set({ refillStartedAt: Date.now() - 2 * HOUR - 1000 }, { merge: true });
    await consumeMessage('u1');
    expect(mockDb.get('subscriptions/u1')!.messageCount).toBe(1);
  });

  it('plan endpoint reports the running countdown and 429 carries nextRefreshAt', async () => {
    primeAuth('u1');
    const started = Date.now() - HOUR;
    seedSub({ plan: 'pro', status: 'active', personas: ['Guide'], period: 'monthly',
      expiresAt: Date.now() + 10 * DAY, messageCount: 100, lastResetAt: Date.now() - 5 * HOUR, refillStartedAt: started });

    const plan = await request(app).get('/api/user/plan').set(authHeader());
    expect(plan.body).toMatchObject({
      messagesRemaining: 0, isLimitReached: true, showRefillTimer: true,
      refreshHours: 3, refillThresholdMessages: 75, nextRefreshAt: started + 3 * HOUR,
    });
    const blocked = await chat('Guide');
    expect(blocked.status).toBe(429);
    expect(blocked.body.nextRefreshAt).toBe(started + 3 * HOUR);
  });

  it('self-heals pre-existing usage at/above 75% by starting the countdown', async () => {
    seedSub({ plan: 'pro', status: 'active', expiresAt: Date.now() + 10 * DAY, messageCount: 80, lastResetAt: Date.now() - 9 * HOUR });
    const state = await getPlanState('u1');
    expect(state.messageCount).toBe(80);
    expect(state.refillStartedAt).toBeGreaterThan(Date.now() - 5000);
  });
});
