import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import nodemailer from 'nodemailer';
import { validAuthEmail } from '../utils/authEmail';
import { NextFunction, Response } from 'express';
import { auth, db } from '../config/firebaseAdmin';
import type { AuthenticatedRequest } from '../middleware/authMiddleware';
import { budget, digest, hour, loginIp, minute, retryAt, tooMany } from '../services/authLimits';

type Identity = NonNullable<AuthenticatedRequest['user']>;
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateCode(): string {
  for (;;) {
    const code = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');
    if (/[A-Z]/.test(code) && /[0-9]/.test(code)) return code;
  }
}

// Only an explicit preview permits older clients to call protected APIs.
// The OTP endpoint itself must always challenge unverified sessions.
async function allowLegacyClients(): Promise<boolean> {
  const config = await db.collection('security').doc('emailOtp').get();
  return config.data()?.mode === 'preview';
}

function session(user: Identity) {
  if (!user.authTime || !user.provider || !validAuthEmail(user.email)) {
    throw new Error('Sign-in with email required');
  }
  return db.collection('users').doc(user.uid).collection('otpSessions').doc(String(user.authTime));
}

function matches(user: Identity, data?: FirebaseFirestore.DocumentData) {
  return data?.email === user.email && data?.provider === user.provider;
}

export async function requireEmailSession(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    if (!(await allowLegacyClients())) {
      const user = req.user!;
      const data = (await session(user).get()).data();
      if (!matches(user, data) || data?.verified !== true) {
        res.status(403).json({ code: 'otp_required', error: 'Update or reopen SafeSpace to verify your email.' });
        return;
      }
    }
    next();
  } catch {
    res.status(503).json({ error: 'Cannot confirm sign-in. Please retry.' });
  }
}

function mailSettings() {
  const provider = process.env.OTP_EMAIL_PROVIDER?.trim().toLowerCase() || 'resend';
  if (provider === 'gmail') {
    const user = process.env.GMAIL_USER?.trim();
    const pass = process.env.GMAIL_APP_PASSWORD?.replace(/\s/g, '');
    if (!user || !/^[a-z0-9.]+@gmail\.com$/i.test(user) || pass?.length !== 16) {
      throw new Error('Incomplete Gmail configuration');
    }
    return { provider, user, pass } as const;
  }
  if (provider !== 'resend' || !process.env.RESEND_API_KEY || !process.env.OTP_FROM) {
    throw new Error('Incomplete email configuration');
  }
  return { provider, key: process.env.RESEND_API_KEY, from: process.env.OTP_FROM } as const;
}

async function deliver(email: string, code: string) {
  const settings = mailSettings();
  const message = {
    subject: 'Your SafeSpace verification code',
    text: 'Your SafeSpace code is ' + code + '. It expires in 10 minutes. Never share it, even with SafeSpace support. If you did not request this, ignore this email. For help, start a new email from the app so your code stays private.',
  };
  if (settings.provider === 'gmail') {
    const transport = nodemailer.createTransport({
      host: 'smtp.gmail.com', port: 465, secure: true,
      auth: { user: settings.user, pass: settings.pass },
      connectionTimeout: 6000, greetingTimeout: 5000, socketTimeout: 10000,
      disableFileAccess: true, disableUrlAccess: true,
    });
    // Wait for Gmail to accept the message before the Vercel function returns.
    const result = await transport.sendMail({
      ...message,
      from: { name: 'SafeSpace', address: settings.user },
      to: { name: '', address: email },
    });
    if (result.accepted.length !== 1) throw new Error('Delivery unavailable');
    return;
  }
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + settings.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...message, from: settings.from, to: [email] }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Delivery unavailable');
}

export async function otpHandler(req: AuthenticatedRequest, res: Response) {
  try {
    const user = req.user!;
    const action = req.body?.action;
    if (!['start', 'verify', 'resend'].includes(action)) {
      res.status(400).json({ error: 'Invalid action.' });
      return;
    }
    if (action === 'verify' && (typeof req.body.code !== 'string' || !/^[A-Za-z0-9]{6}$/.test(req.body.code))) {
      res.status(400).json({ error: 'Enter the six letters and numbers from your email.' });
      return;
    }
    const ref = session(user);
    const { email, provider } = user;
    if ((process.env.OTP_SECRET?.length ?? 0) < 32) {
      throw new Error('Incomplete email configuration');
    }
    const answer = typeof req.body.code === 'string' ? req.body.code.trim().toUpperCase() : '';
    const code = generateCode();
    const nonce = randomUUID();
    const ip = loginIp(req);
    const failures = budget(digest('failed-codes', user.uid), 10, 10 * minute);

    const result = await db.runTransaction(async tx => {
      const data = (await tx.get(ref)).data();
      const same = matches(user, data);
      const now = Date.now();
      if (same && data?.verified === true) return 'verified';
      const active = same && data && data.expires > now && data.remaining > 0;
      if (action === 'start' && active) return 'pending';
      if (action === 'verify' && (!active || !data)) return 'expired';
      const failed = (await tx.get(failures.ref)).data() || {};
      const failureCount = failed.until > now ? failed.count : 0;
      if (failureCount >= failures.max) return retryAt(failed.until, now);
      if (action === 'verify' && data) {
        const supplied = digest(ref.path, data.nonce, answer);
        if (!/^[A-Z0-9]{6}$/.test(answer) || !timingSafeEqual(Buffer.from(data.hash), Buffer.from(supplied))) {
          const until = failureCount ? failed.until : now + failures.windowMs;
          tx.set(failures.ref, { count: failureCount + 1, until, deleteAfter: new Date(until) });
          tx.set(ref, { ...data, remaining: data.remaining - 1 });
          if (failureCount + 1 >= failures.max) return retryAt(until, now);
          return data.remaining === 1 ? 'expired' : 'incorrect';
        }
        // Replace the challenge atomically, removing the digest and nonce.
        if (failureCount) tx.delete(failures.ref);
        tx.set(ref, { email, provider, verified: true });
        return 'verified';
      }
      mailSettings(); // Validate before charging the send limits.
      const limits = [budget(digest('email', email.toLowerCase()), 5)];
      if (ip) {
        limits.push(budget(digest('ip', ip), 60));
        if (!same) {
          // Do not rely on the app to report whether this is a new account.
          const record = await auth.getUser(user.uid);
          const recent = Date.parse(record.metadata.creationTime) > now - hour;
          limits.push(recent
            ? budget(digest('registration', ip), 20)
            : budget(digest('login', ip), 30, 10 * minute));
        }
      }
      const counters = await Promise.all(limits.map(item => tx.get(item.ref)));
      const counts = counters.map(item => item.data() || {});
      let retry = (counts[0].last || 0) + minute;
      counts.forEach((c, i) => {
        if (c.until > now && c.count >= limits[i].max) retry = Math.max(retry, c.until);
      });
      if (retry > now) return retryAt(retry, now);
      counts.forEach((c, i) => {
        const until = c.until > now ? c.until : now + limits[i].windowMs;
        tx.set(limits[i].ref, { last: now, until, count: c.until > now ? c.count + 1 : 1,
          deleteAfter: new Date(until) });
      });
      tx.set(ref, { email, provider, nonce, hash: digest(ref.path, nonce, code),
        expires: now + 10 * minute, remaining: 5, deleteAfter: new Date(now + 10 * minute) });
      return 'send';
    });
    if (result === 'send') {
      try {
        await deliver(email, code);
        console.log('[otp] provider accepted email');
      } catch {
        console.warn('[otp] email delivery failed');
        await db.runTransaction(async tx => {
          if ((await tx.get(ref)).data()?.nonce === nonce) tx.delete(ref);
        });
        throw new Error('Delivery failed');
      }
    }
    if (typeof result === 'object') {
      tooMany(res, result.retryAfterSeconds);
    } else if (result === 'expired' || result === 'incorrect') {
      res.status(400).json({ error: result === 'expired' ? 'Code expired or attempts used. Request another code.' : 'Incorrect code. Try again.' });
    } else {
      if (result === 'verified') console.log('[otp] verified session');
      if (result === 'pending') console.log('[otp] existing challenge');
      res.json({ verified: result === 'verified' });
    }
  } catch {
    res.status(503).json({ error: 'Email verification is unavailable. Please try again shortly.' });
  }
}
