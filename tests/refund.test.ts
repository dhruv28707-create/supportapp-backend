import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import {
  primeAuth,
  authHeader,
  resetAll,
  mockDb,
  mockFetch,
  jsonResponse,
  mockRazorpayOrdersCreate,
  mockRazorpayPaymentsFetch,
  mockRazorpayPaymentsRefund,
} from './setup';
import { computeRefundQuote } from '../src/config/refundPolicy';

const { createApp } = await import('../src/app');
const app = createApp();

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

describe('refund policy math', () => {
  const paid = 100_000; // paise
  const t0 = 1_000_000_000_000;

  it('pays full within 1 hour, half within 12, quarter within 24, nothing after', () => {
    expect(computeRefundQuote(t0, paid, 0, t0 + 30 * MIN)).toMatchObject({ percent: 100, label: 'full', amountPaise: 100_000 });
    expect(computeRefundQuote(t0, paid, 0, t0 + HOUR)).toMatchObject({ percent: 100 });
    expect(computeRefundQuote(t0, paid, 0, t0 + HOUR + MIN)).toMatchObject({ percent: 50, label: 'half', amountPaise: 50_000 });
    expect(computeRefundQuote(t0, paid, 0, t0 + 12 * HOUR)).toMatchObject({ percent: 50 });
    expect(computeRefundQuote(t0, paid, 0, t0 + 13 * HOUR)).toMatchObject({ percent: 25, label: 'quarter', amountPaise: 25_000 });
    expect(computeRefundQuote(t0, paid, 0, t0 + 24 * HOUR)).toMatchObject({ percent: 25 });
    expect(computeRefundQuote(t0, paid, 0, t0 + 24 * HOUR + MIN)).toBeNull();
  });

  it('rounds the refund down to a whole paise', () => {
    expect(computeRefundQuote(t0, 22_701, 0, t0 + 20 * HOUR)!.amountPaise).toBe(5_675);
  });

  it('after 3 full refunds a would-be full refund is paid as half', () => {
    const q = computeRefundQuote(t0, paid, 3, t0 + 10 * MIN)!;
    expect(q).toMatchObject({ percent: 50, label: 'half', amountPaise: 50_000, fullRefundLimitReached: true });
    expect(computeRefundQuote(t0, paid, 2, t0 + 10 * MIN)).toMatchObject({ percent: 100 });
  });

  it('ignores bad input instead of refunding', () => {
    expect(computeRefundQuote(NaN, paid, 0)).toBeNull();
    expect(computeRefundQuote(t0, 0, 0, t0)).toBeNull();
  });
});

describe('refund endpoint', () => {
  function chat(personality: string) {
    return request(app).post('/api/chat').set(authHeader()).send({ message: 'hi', personality });
  }

  async function buy(personas: string[], orderId: string, paymentId: string) {
    mockRazorpayOrdersCreate.mockImplementation(async (o: { amount: number }) => ({ id: orderId, amount: o.amount, currency: 'INR' }));
    const order = await request(app)
      .post('/api/payment-order')
      .set(authHeader())
      .send({ personas, plan: 'pro', period: 'monthly' });
    expect(order.status).toBe(200);
    const amount = Number(mockDb.get(`payments/${orderId}`)!.amount);
    mockRazorpayPaymentsFetch.mockResolvedValue({ status: 'captured', order_id: orderId, amount, currency: 'INR' });
    const sig = crypto.createHmac('sha256', 'test_secret').update(`${orderId}|${paymentId}`).digest('hex');
    const verified = await request(app)
      .post('/api/payment-verify')
      .set(authHeader())
      .send({ razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig });
    expect(verified.status).toBe(200);
    return amount;
  }

  /** Pretend the payment was made `ago` ms ago. */
  function backdate(orderId: string, ago: number) {
    mockDb.collection('payments').doc(orderId).set({ paidAt: new Date(Date.now() - ago) }, { merge: true });
  }

  const getOptions = () => request(app).get('/api/payment-refund').set(authHeader());
  const refund = (orderId: string) => request(app).post('/api/payment-refund').set(authHeader()).send({ orderId });

  beforeEach(() => {
    resetAll();
    primeAuth('u1');
    mockFetch.mockResolvedValue(jsonResponse({ choices: [{ message: { content: 'hey' } }] }));
    mockRazorpayPaymentsRefund.mockImplementation(async () => ({ id: 'rfnd_1' }));
  });

  it('shows no refund option to a user who bought nothing', async () => {
    const res = await getOptions();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ canRefund: false, orders: [], fullRefundsRemaining: 3 });
    expect(res.body.policy.maxFullRefunds).toBe(3);
  });

  it('offers a full refund right after buying, then refunds it and locks the persona', async () => {
    const amount = await buy(['Guide'], 'order_1', 'pay_1');
    expect((await chat('Guide')).status).toBe(200);

    const options = await getOptions();
    expect(options.body.canRefund).toBe(true);
    expect(options.body.orders[0]).toMatchObject({
      orderId: 'order_1',
      personas: ['Guide'],
      refundPercent: 100,
      refundLabel: 'full',
      refundAmountPaise: amount,
    });

    const res = await refund('order_1');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, refundedAmountPaise: amount, percent: 100, accessRevoked: true });
    expect(mockRazorpayPaymentsRefund).toHaveBeenCalledTimes(1);
    expect(mockRazorpayPaymentsRefund.mock.calls[0][0]).toBe('pay_1');
    expect(mockRazorpayPaymentsRefund.mock.calls[0][1]).toMatchObject({ amount, speed: 'normal' });

    // Access is gone: Guide is locked again and the account is back on free.
    expect(mockDb.get('subscriptions/u1')).toMatchObject({ plan: 'free', personas: [] });
    const locked = await chat('Guide');
    expect(locked.status).toBe(403);
    expect(locked.body.code).toBe('persona_locked');

    // The order is closed and counted.
    expect(mockDb.get('payments/order_1')).toMatchObject({ accessRevoked: true, refund: { state: 'refunded', percent: 100 } });
    expect(mockDb.get('refundGuards/uid_u1')).toMatchObject({ fullRefunds: 1 });
    expect((await getOptions()).body.canRefund).toBe(false);
  });

  it('refuses a second refund of the same order and never calls Razorpay twice', async () => {
    await buy(['Guide'], 'order_1', 'pay_1');
    expect((await refund('order_1')).status).toBe(200);
    const again = await refund('order_1');
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('already_refunded');
    expect(mockRazorpayPaymentsRefund).toHaveBeenCalledTimes(1);
  });

  it('pays half after 1 hour and a quarter after 12 hours, and still locks access', async () => {
    const amount = await buy(['Guide'], 'order_1', 'pay_1');
    backdate('order_1', 5 * HOUR);
    const half = await refund('order_1');
    expect(half.body).toMatchObject({ percent: 50, label: 'half', refundedAmountPaise: Math.floor(amount / 2) });
    expect((await chat('Guide')).status).toBe(403);
    // Half refunds do not use up the full-refund allowance.
    expect(mockDb.get('refundGuards/uid_u1')).toBeUndefined();

    mockDb.reset();
    mockDb.set('security/emailOtp', { mode: 'preview' }, false);
    await mockDb.collection('accountEligibility').doc('u1').set({ adult: true });
    const amount2 = await buy(['Mentor'], 'order_2', 'pay_2');
    backdate('order_2', 20 * HOUR);
    const quarter = await refund('order_2');
    expect(quarter.body).toMatchObject({ percent: 25, label: 'quarter', refundedAmountPaise: Math.floor(amount2 / 4) });
    expect((await chat('Mentor')).status).toBe(403);
  });

  it('closes the option after 24 hours', async () => {
    await buy(['Guide'], 'order_1', 'pay_1');
    backdate('order_1', 25 * HOUR);
    expect((await getOptions()).body.canRefund).toBe(false);
    const res = await refund('order_1');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('window_closed');
    expect(mockRazorpayPaymentsRefund).not.toHaveBeenCalled();
    expect((await chat('Guide')).status).toBe(200); // purchase stays
  });

  it('allows only 3 full refunds per user; the next one inside the hour is half', async () => {
    mockDb.collection('refundGuards').doc('uid_u1').set({ fullRefunds: 3 }, { merge: false });
    const amount = await buy(['Guide'], 'order_1', 'pay_1');
    const options = await getOptions();
    expect(options.body.fullRefundsRemaining).toBe(0);
    expect(options.body.orders[0]).toMatchObject({ refundPercent: 50, fullRefundLimitReached: true });
    const res = await refund('order_1');
    expect(res.body).toMatchObject({ percent: 50, refundedAmountPaise: Math.floor(amount / 2) });
  });

  it('keeps the full-refund count across a deleted-and-recreated account (same email)', async () => {
    primeAuth('u1', 'same@test.dev');
    await buy(['Guide'], 'order_1', 'pay_1');
    await refund('order_1');
    // New uid, same email: the email-keyed guard still remembers.
    primeAuth('u2', 'same@test.dev');
    const res = await getOptions();
    expect(res.body.fullRefundsUsed).toBe(1);
  });

  it('gives the cap back and keeps access when Razorpay refuses', async () => {
    await buy(['Guide'], 'order_1', 'pay_1');
    mockRazorpayPaymentsRefund.mockRejectedValue({ statusCode: 500, error: { code: 'SERVER_ERROR', description: 'boom' } });
    const res = await refund('order_1');
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('refund_failed');
    expect((await chat('Guide')).status).toBe(200);
    expect(mockDb.get('refundGuards/uid_u1')).toMatchObject({ fullRefunds: 0 });

    mockRazorpayPaymentsRefund.mockImplementation(async () => ({ id: 'rfnd_2' }));
    expect((await refund('order_1')).status).toBe(200); // retry works
  });

  it('removes only the refunded purchase when two were bought', async () => {
    await buy(['Guide'], 'order_1', 'pay_1');
    await buy(['Mentor'], 'order_2', 'pay_2');
    expect(mockDb.get('subscriptions/u1')!.personas).toEqual(['Guide', 'Mentor']);

    const res = await refund('order_2');
    expect(res.status).toBe(200);
    expect(mockDb.get('subscriptions/u1')).toMatchObject({ plan: 'pro', personas: ['Guide'] });
    expect((await chat('Guide')).status).toBe(200);
    expect((await chat('Mentor')).status).toBe(403);
  });

  it("will not refund someone else's order, and validates the request", async () => {
    await buy(['Guide'], 'order_1', 'pay_1');
    primeAuth('u2', 'u2@test.dev');
    const res = await refund('order_1');
    expect(res.status).toBe(404);
    expect(mockRazorpayPaymentsRefund).not.toHaveBeenCalled();

    const bad = await request(app).post('/api/payment-refund').set(authHeader()).send({});
    expect(bad.status).toBe(400);
    expect((await request(app).get('/api/payment-refund')).status).toBe(401);
  });
});

describe('Razorpay refund webhook', () => {
  function webhook(event: object) {
    vi.stubEnv('RAZORPAY_WEBHOOK_SECRET', 'wh_secret');
    const body = JSON.stringify(event);
    const sig = crypto.createHmac('sha256', 'wh_secret').update(body).digest('hex');
    return request(app)
      .post('/api/webhooks/razorpay')
      .set('x-razorpay-signature', sig)
      .set('Content-Type', 'application/json')
      .send(body);
  }

  beforeEach(() => {
    resetAll();
    mockDb.collection('payments').doc('order_w').set(
      { uid: 'u1', tier: 'pro_monthly', amount: 3000, status: 'paid', plan: 'pro', personas: ['Guide'], razorpay_payment_id: 'pay_w', paidAt: new Date() },
      { merge: false }
    );
    mockDb.collection('subscriptions').doc('u1').set(
      { plan: 'pro', status: 'active', personas: ['Guide'], period: 'monthly', expiresAt: Date.now() + 10 * 86400000, messageCount: 0, lastResetAt: Date.now(), lastOrderId: 'order_w' },
      { merge: false }
    );
    primeAuth('u1');
    mockFetch.mockResolvedValue(jsonResponse({ choices: [{ message: { content: 'hey' } }] }));
  });

  const refundEvent = (name: string, amount = 3000) => ({
    event: name,
    payload: {
      refund: { entity: { id: 'rfnd_w', payment_id: 'pay_w', amount } },
      payment: { entity: { id: 'pay_w', order_id: 'order_w' } },
    },
  });

  it.each([
    ['full', 3000],
    ['partial', 1000],
  ])('a %s refund made in the Razorpay dashboard locks the persona', async (_name, amount) => {
    const res = await webhook(refundEvent('refund.processed', amount));
    expect(res.status).toBe(200);
    expect(mockDb.get('subscriptions/u1')).toMatchObject({ plan: 'free', personas: [] });
    expect(mockDb.get('payments/order_w')).toMatchObject({ accessRevoked: true, refund: { state: 'refunded', source: 'dashboard' } });
    const locked = await request(app).post('/api/chat').set(authHeader()).send({ message: 'hi', personality: 'Guide' });
    expect(locked.status).toBe(403);
  });

  it('is idempotent and also reacts to refund.created', async () => {
    expect((await webhook(refundEvent('refund.created'))).status).toBe(200);
    expect((await webhook(refundEvent('refund.processed'))).status).toBe(200);
    expect(mockDb.get('subscriptions/u1')).toMatchObject({ plan: 'free' });
  });

  it('looks the order up from the payment when the event does not embed it', async () => {
    mockRazorpayPaymentsFetch.mockResolvedValue({ order_id: 'order_w' });
    const res = await webhook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_w', payment_id: 'pay_w', amount: 3000 } } } });
    expect(res.status).toBe(200);
    expect(mockDb.get('subscriptions/u1')).toMatchObject({ plan: 'free' });
  });

  it('acknowledges refunds for unknown orders without error', async () => {
    const res = await webhook({ event: 'refund.processed', payload: { refund: { entity: { id: 'r', payment_id: 'p', amount: 1 } }, payment: { entity: { id: 'p', order_id: 'nope' } } } });
    expect(res.status).toBe(200);
  });

  it('still rejects an unsigned refund event', async () => {
    const res = await request(app).post('/api/webhooks/razorpay').set('Content-Type', 'application/json').send('{}');
    expect(res.status).toBe(400);
  });
});
