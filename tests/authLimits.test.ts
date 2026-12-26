import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { authHeader, mockAuth, mockDb, mockFetch, resetAll } from './setup';
import app from '../src/app';

const attempt = (action: string, email = 'owner@example.org', ip = '192.0.2.1') =>
  request(app).post('/api/auth/attempt').set('x-vercel-forwarded-for', ip)
    .send({ action, email, provider: 'password' });
const otp = (action = 'start') => request(app).post('/api/auth/otp').set(authHeader()).send({ action, code: '000000' });
const now = Date.now();
const user = (n: number) => ({ uid: 'u' + n, email: 'user' + n + '@example.org', auth_time: 125 + n,
  firebase: { sign_in_provider: 'google.com' } });

beforeEach(() => {
  resetAll();
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('OTP_SECRET', 's'.repeat(64));
  vi.stubEnv('OTP_EMAIL_PROVIDER', 'resend');
  vi.stubEnv('OTP_FROM', 'test@example.org');
  vi.stubEnv('RESEND_API_KEY', 'test');
  vi.spyOn(Date, 'now').mockReturnValue(now);
  mockFetch.mockResolvedValue({ ok: true });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('server authentication budgets', () => {
  it('rejects malformed auth input before counter writes', async () => {
    for (const email of ['<b>user</b>@example.org', 'a..b@example.org', 'a@-bad.example',
      'a@b.org\n', 'a,b@c.org', 'x'.repeat(65) + '@example.org', 'a@example.org;other@example.org']) {
      expect((await attempt('register', email)).status).toBe(400);
    }
    for (const body of [
      { provider: 'password', email: { value: 'user@example.org' } },
      { provider: 'google', email: 'user@example.org' },
      { provider: 'password', email: 'user@example.org', role: 'admin' },
    ]) {
      expect((await request(app).post('/api/auth/attempt').send({ action: 'login', ...body })).status).toBe(400);
    }
    expect(mockDb.paths().filter(path => path.startsWith('otpLimits/'))).toHaveLength(0);
    expect((await attempt('login', "o'connor+test@example.org")).status).toBe(204);
  });
  it.each([['login', 5, 600], ['register', 3, 3600], ['reset', 3, 3600]] as const)(
    'limits concurrent %s calls and permits retry after expiry', async (action, max, seconds) => {
      const results = await Promise.all(Array.from({ length: max + 1 }, () => attempt(action)));
      expect(results.filter(r => r.status === 204)).toHaveLength(max);
      const rejected = await attempt(action, 'OWNER@example.org');
      expect(rejected.status).toBe(429);
      expect(rejected.headers['retry-after']).toBe(String(seconds));
      expect((await attempt(action, 'owner@example.org', '192.0.2.2')).status).toBe(204);
      expect(mockDb.paths().join()).not.toMatch(/owner|192\.0/);
      expect(mockAuth.getUser).not.toHaveBeenCalled();
      vi.mocked(Date.now).mockReturnValue(now + seconds * 1000);
      expect((await attempt(action)).status).toBe(204);
    });

  it('shares the network budget across Google and password requests', async () => {
    for (let i = 0; i < 20; i++) expect((await attempt('register', 'u' + i + '@example.org')).status).toBe(204);
    const result = await request(app).post('/api/auth/attempt').set('x-vercel-forwarded-for', '192.0.2.1')
      .send({ action: 'register', provider: 'google' });
    expect(result.status).toBe(429);
    expect((await attempt('login')).status).toBe(204);
  });

  it('rejects invalid requests and fails closed if counter storage is unavailable', async () => {
    expect((await attempt('other')).status).toBe(400);
    vi.spyOn(mockDb, 'runTransaction').mockRejectedValueOnce(new Error('unavailable'));
    expect((await attempt('login')).status).toBe(503);
  });

  it('keeps the failed code budget across resends and sign-ins', async () => {
    mockAuth.verifyIdToken.mockResolvedValue(user(1));
    await otp();
    for (let i = 0; i < 5; i++) expect((await otp('verify')).status).toBe(400);
    vi.mocked(Date.now).mockReturnValue(now + 61_000);
    mockAuth.verifyIdToken.mockResolvedValue({ ...user(1), auth_time: 999 });
    expect((await otp('resend')).status).toBe(200);
    for (let i = 0; i < 4; i++) await otp('verify');
    const denied = await otp('verify');
    expect(denied.status).toBe(429);
    expect(denied.body.retryAfterSeconds).toBe(539);
    expect((await otp('start')).status).toBe(429);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each([[true, 20], [false, 30]] as const)('enforces OTP issuance across accounts, new=%s', async (recent, max) => {
    mockAuth.getUser.mockResolvedValue({ metadata: { creationTime: new Date(now - (recent ? 0 : 86400000)).toUTCString() } });
    for (let i = 0; i < max; i++) {
      mockAuth.verifyIdToken.mockResolvedValue(user(i));
      expect((await otp()).status).toBe(200);
    }
    mockAuth.verifyIdToken.mockResolvedValue(user(max));
    expect((await otp('resend')).status).toBe(429);
    expect(mockFetch).toHaveBeenCalledTimes(max);
    mockAuth.verifyIdToken.mockResolvedValue(user(0));
    expect((await otp()).status).toBe(200);
  });
});
