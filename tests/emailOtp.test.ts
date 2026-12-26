import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { authHeader, mockAppCheck, mockAuth, mockDb, mockFetch, resetAll } from './setup';
import app from '../src/app';

const smtp = vi.hoisted(() => ({ sendMail: vi.fn(), createTransport: vi.fn() }));
vi.mock('nodemailer', () => ({ default: { createTransport: smtp.createTransport } }));

const identity = { uid: 'user', auth_time: 1234, email: 'registered@example.org',
  firebase: { sign_in_provider: 'password' } };
const mode = (value: string) => mockDb.collection('security').doc('emailOtp').set({ mode: value });
const otp = (action = 'start', code?: string) => request(app).post('/api/auth/otp').set(authHeader())
  .send({ action, code, email: 'ignored@example.org' });
const age = () => request(app).get('/api/user/age').set(authHeader());
const mail = () => JSON.parse(mockFetch.mock.calls.at(-1)![1].body);
const currentCode = () => mail().text.match(/code is ([A-Z0-9]{6})\./)[1];

beforeEach(async () => {
  resetAll();
  vi.stubEnv('OTP_EMAIL_PROVIDER', 'resend');
  smtp.createTransport.mockReset().mockReturnValue({ sendMail: smtp.sendMail });
  smtp.sendMail.mockReset();
  vi.stubEnv('OTP_SECRET', 'x'.repeat(40));
  vi.stubEnv('OTP_FROM', 'test@example.org');
  vi.stubEnv('RESEND_API_KEY', 'fixture');
  mockAuth.verifyIdToken.mockResolvedValue(identity);
  mockFetch.mockResolvedValue({ ok: true });
  await mode('required');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('email gate', () => {
  it('rejects non-string or malformed codes without granting access or sending mail', async () => {
    for (const code of [['ABC123'], { value: 'ABC123' }, 'abc1234', '<b>hi</b>', 123456]) {
      const result = await request(app).post('/api/auth/otp').set(authHeader()).send({ action: 'verify', code });
      expect(result.status).toBe(400);
    }
    expect(mockFetch).not.toHaveBeenCalled();
    expect((await age()).status).toBe(403);
  });
  it.each(['password', 'google.com'])('binds approval to a %s login', async provider => {
    const user = { ...identity, firebase: { sign_in_provider: provider } };
    mockAuth.verifyIdToken.mockResolvedValue(user);
    expect((await age()).body.code).toBe('otp_required');
    expect((await otp()).body).toEqual({ verified: false });
    expect(mail().to).toEqual([identity.email]);
    const code = currentCode();
    expect(code).toMatch(/[0-9]/);
    expect(code).toMatch(/[A-Z]/);
    await otp();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect((await otp('resend')).status).toBe(429);
    expect((await otp('verify', code.toLowerCase())).body.verified).toBe(true);
    expect((await age()).status).toBe(200);
    expect((await otp()).body.verified).toBe(true);
    mockAuth.verifyIdToken.mockResolvedValue({ ...user, auth_time: 1235 });
    expect((await age()).status).toBe(403);
    expect((await otp('verify', code)).status).toBe(400);
    mockAuth.verifyIdToken.mockResolvedValue({ ...user, email: 'changed@example.org' });
    expect((await age()).status).toBe(403);
  });
  it('limits guesses and expires codes', async () => {
    const clock = vi.spyOn(Date, 'now');
    const now = Date.now();
    await otp();
    const code = currentCode();
    for (let n = 0; n < 5; n++) expect((await otp('verify', '000000')).status).toBe(400);
    expect((await otp('verify', code)).status).toBe(400);
    clock.mockReturnValue(now + 62000);
    expect((await otp('resend')).status).toBe(200);
    clock.mockReturnValue(now + 700000);
    expect((await otp('verify', currentCode())).status).toBe(400);
    expect((await age()).status).toBe(403);
  });
  it('fails closed on delivery errors or missing settings', async () => {
    mockFetch.mockResolvedValue({ ok: false });
    expect((await otp()).status).toBe(503);
    expect((await otp('verify', currentCode())).status).toBe(400);
    vi.stubEnv('OTP_SECRET', '');
    expect((await otp()).status).toBe(503);
    expect((await age()).status).toBe(403);
  });
  it.each(['missing', 'off', 'typo'])('requires a code with %s configuration', async status => {
    if (status === 'missing') mockDb.delete('security/emailOtp');
    else await mode(status);
    expect((await age()).status).toBe(403);
    expect((await otp()).body).toEqual({ verified: false });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect((await age()).status).toBe(403);
    expect((await otp('verify', currentCode())).body.verified).toBe(true);
    expect((await age()).status).toBe(200);
  });
  it('allows legacy requests only in preview and still sends a code', async () => {
    await mode('preview');
    expect((await age()).status).toBe(200);
    expect((await otp()).body.verified).toBe(false);
  });
  it('checks attestation across routes and consumes only on OTP', async () => {
    await mode('preview');
    vi.stubEnv('ENABLE_APP_CHECK', 'true');
    expect((await age()).status).toBe(200);
    vi.stubEnv('APP_CHECK_REQUIRED', 'true');
    vi.stubEnv('APP_CHECK_CONSUME', 'true');
    expect((await age()).status).toBe(403);
    expect((await otp()).status).toBe(403);
    mockAppCheck.verifyToken.mockResolvedValue({ appId: 'test' });
    expect((await age().set('x-firebase-appcheck', 'cached')).status).toBe(200);
    expect(mockAppCheck.verifyToken).toHaveBeenCalledWith('cached', { consume: false });
    expect((await otp().set('x-firebase-appcheck', 'limited')).status).toBe(200);
    expect(mockAppCheck.verifyToken).toHaveBeenCalledWith('limited', { consume: true });
  });
});

describe('Gmail delivery', () => {
  beforeEach(() => {
    vi.stubEnv('OTP_EMAIL_PROVIDER', 'gmail');
    vi.stubEnv('GMAIL_USER', 'fixture@gmail.com');
    vi.stubEnv('GMAIL_APP_PASSWORD', 'abcd efgh ijkl mnop');
    vi.stubEnv('RESEND_API_KEY', '');
    vi.stubEnv('OTP_FROM', '');
  });

  it('publishes only the sender address and supports a future custom inbox', async () => {
    vi.stubEnv('SUPPORT_EMAIL', '');
    const config = () => request(app).get('/api/app-config');
    const current = await config();
    expect(current.body.supportEmail).toBe('fixture@gmail.com');
    expect(current.text).not.toContain('abcd');
    vi.stubEnv('SUPPORT_EMAIL', 'help@example.org');
    expect((await config()).body.supportEmail).toBe('help@example.org');
    vi.stubEnv('SUPPORT_EMAIL', 'help@example.org?cc=other@example.org');
    expect((await config()).body.supportEmail).toBeNull();
  });

  it('sends to the authenticated email over TLS without a domain', async () => {
    smtp.sendMail.mockResolvedValue({ accepted: [identity.email] });
    expect((await otp()).body).toEqual({ verified: false });
    expect(smtp.createTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: 'smtp.gmail.com', port: 465, secure: true,
      auth: { user: 'fixture@gmail.com', pass: 'abcdefghijklmnop' },
    }));
    const message = smtp.sendMail.mock.calls[0][0];
    expect(message.to.address).toBe(identity.email);
    expect(message.from.address).toBe('fixture@gmail.com');
    expect(mockFetch).not.toHaveBeenCalled();
    const code = message.text.match(/code is ([A-Z0-9]{6})\./)[1];
    expect((await otp('verify', code)).body.verified).toBe(true);
  });

  it('blocks access on Gmail rejection without disclosing the provider error', async () => {
    smtp.sendMail.mockRejectedValue(new Error('private failure'));
    const response = await otp();
    expect(response.status).toBe(503);
    expect(response.text).not.toContain('private failure');
    expect((await age()).status).toBe(403);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not send when Gmail credentials are missing', async () => {
    vi.stubEnv('GMAIL_APP_PASSWORD', '');
    expect((await otp()).status).toBe(503);
    expect(smtp.sendMail).not.toHaveBeenCalled();
  });
});
