import { Request, Response } from 'express';
import { sendToAllUsers } from '../services/notificationService';

/** Called by Vercel Cron, which sends CRON_SECRET as a bearer token. */
export async function dailyCheckinHandler(req: Request, res: Response): Promise<void> {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  try {
    await sendToAllUsers(
      'How was your day?',
      'Is everything all good? If you want to share anything, we are here to listen.'
    );
    res.json({ ok: true });
  } catch (error) {
    console.error('[notify] Daily check-in failed:', error);
    res.status(500).json({ error: 'Failed to send' });
  }
}
