import { Request, Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { send } from '@vercel/queue';
import { db } from '../config/firebaseAdmin';
import { sendToAllUsers } from '../services/notificationService';

const minute = 60_000;
const istOffset = 330 * minute;
const deliveryWindow = 15 * minute;
export const CHECKIN_TOPIC = 'safespace-daily-checkin';

// India uses UTC+05:30 year-round. Compute the date in India even on UTC servers.
export function checkinTime(now: number) {
  const day = new Date(now + istOffset).toISOString().slice(0, 10);
  return { day, due: Date.parse(day + 'T18:00:00+05:30') };
}

// Hobby cron runs anywhere in the selected UTC hour. Prepare in the 11:00
// UTC hour, then let the queue wait until 12:30 UTC (18:00 IST).
export async function dailyCheckinHandler(req: Request, res: Response): Promise<void> {
  const secret = process.env.CRON_SECRET;
  const expected = Buffer.from('Bearer ' + secret);
  const actual = Buffer.from(req.headers.authorization || '');
  if (!secret || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    console.warn('[checkin] denied:', secret ? 'invalid authorization' : 'missing CRON_SECRET');
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const now = Date.now();
  const { day, due } = checkinTime(now);
  if (now >= due + deliveryWindow) {
    res.json({ skipped: 'outside delivery window' });
    return;
  }
  try {
    const delaySeconds = Math.max(0, Math.ceil((due - now) / 1000));
    await send(CHECKIN_TOPIC, { day }, {
      delaySeconds,
      retentionSeconds: delaySeconds + deliveryWindow / 1000,
      idempotencyKey: 'checkin-' + day,
    });
    console.log('[checkin] queued for', day, '18:00 IST');
    res.status(202).json({ scheduledFor: day + 'T18:00:00+05:30' });
  } catch {
    console.error('[checkin] queue submission failed', day);
    res.status(503).json({ error: 'Could not schedule check-in' });
  }
}

// Private Vercel queue consumer. Never accept notification text from the producer.
export async function deliverDailyCheckin(message: { day: string }): Promise<void> {
  const now = Date.now();
  const { day, due } = checkinTime(now);
  if (message?.day !== day || now >= due + deliveryWindow) return;
  if (now < due) throw new Error('Check-in not due yet');

  const ref = db.collection('dailyCheckins').doc(day);
  const claimed = await db.runTransaction(async tx => {
    const state = (await tx.get(ref)).data();
    if (state?.status === 'accepted') return false;
    if (state?.leaseUntil > now) throw new Error('Check-in in progress');
    tx.set(ref, { status: 'sending', leaseUntil: now + 90_000 });
    return true;
  });
  if (!claimed) return;

  try {
    await sendToAllUsers(
      'How was your day?',
      'Is everything all good? If you want to share anything, we are here to listen.',
      day
    );
  } catch {
    console.error('[checkin] Firebase send failed', day);
    await ref.set({ status: 'failed' });
    throw new Error('Retry daily check-in');
  }
  await ref.set({ status: 'accepted', acceptedAt: new Date() });
  console.log('[checkin] Firebase accepted daily reminder', day);
}
