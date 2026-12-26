import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request, Response } from 'express';
import { db } from '../config/firebaseAdmin';
import { extractClientIp } from '../utils/request';
import { validAuthEmail } from '../utils/authEmail';

export const minute = 60_000;
export const hour = 60 * minute;

export function loginIp(req: Request) {
  const forwarded = process.env.VERCEL === '1' && req.get('x-vercel-forwarded-for')?.split(',')[0]?.trim();
  return forwarded && isIP(forwarded) ? forwarded : extractClientIp(req);
}

export function digest(...parts: string[]) {
  const secret = process.env.OTP_SECRET;
  if (!secret || secret.length < 32) throw new Error('Missing OTP configuration');
  return createHmac('sha256', secret).update(JSON.stringify(parts)).digest('hex');
}

export function budget(key: string, max: number, windowMs = hour) {
  return { ref: db.collection('otpLimits').doc(key), max, windowMs };
}

export function retryAt(until: number, now: number) {
  return { retryAfterSeconds: Math.max(1, Math.ceil((until - now) / 1000)) };
}

export function tooMany(res: Response, seconds: number) {
  res.set('Retry-After', String(seconds));
  const wait = seconds < 60 ? seconds + ' seconds' : Math.ceil(seconds / 60) + ' min';
  res.status(429).json({ retryAfterSeconds: seconds, error: 'Too many attempts. Try again in ' + wait + '.' });
}

const policies = {
  login: { network: 30, address: 5, windowMs: 10 * minute },
  register: { network: 20, address: 3, windowMs: hour },
  reset: { network: 10, address: 3, windowMs: hour },
};

// Before the Firebase SDK call. Only counts requests made through SafeSpace.
// No account lookups. Pair the email with the network to avoid global lockout.
export async function authAttemptHandler(req: Request, res: Response) {
  const { action, provider, email } = req.body || {};
  if ((action !== 'login' && action !== 'register' && action !== 'reset') ||
      (provider !== 'password' && provider !== 'google') ||
      (action === 'reset' && provider !== 'password') ||
      Object.keys(req.body).some(key => !['action', 'provider', 'email'].includes(key)) ||
      (provider === 'google' ? email !== undefined : !validAuthEmail(email))) {
    res.status(400).json({ error: 'Invalid sign-in request.' });
    return;
  }
  try {
    const ip = loginIp(req);
    if (!ip) throw new Error('Missing client network');
    const policy = policies[action as keyof typeof policies];
    const limits = [budget(digest('attempt', action, ip), policy.network, policy.windowMs)];
    if (provider === 'password') {
      limits.push(budget(digest('attempt', action, ip, email.trim().toLowerCase()), policy.address, policy.windowMs));
    }
    const wait = await db.runTransaction(async tx => {
      const now = Date.now();
      const rows = await Promise.all(limits.map(limit => tx.get(limit.ref)));
      const recent = rows.map(row => {
        const times: number[] = row.data()?.times ?? [];
        return times.filter(t => t > now - policy.windowMs);
      });
      let until = now;
      recent.forEach((times, i) => {
        if (times.length >= limits[i].max) until = Math.max(until, times[0] + policy.windowMs);
      });
      if (until > now) return retryAt(until, now);
      limits.forEach((limit, i) => tx.set(limit.ref, {
        times: [...recent[i], now], deleteAfter: new Date(now + policy.windowMs),
      }));
      return null;
    });
    if (wait) return tooMany(res, wait.retryAfterSeconds);
    res.status(204).end();
  } catch {
    res.status(503).json({ error: 'Cannot check sign-in attempts right now. Please retry.' });
  }
}
