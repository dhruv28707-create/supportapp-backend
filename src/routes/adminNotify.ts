import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/authMiddleware';
import { sendToAllUsers } from '../services/notificationService';
import { db } from '../config/firebaseAdmin';
import { RATE_LIMITS_COLLECTION } from '../services/rateLimitService';

/** POST /api/admin/notify: the admin's only extra power. */
export async function adminNotifyHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  if (!req.user?.isAdmin) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!title || !body || title.length > 100 || body.length > 500) {
    res.status(400).json({ error: 'Title (1-100) and message (1-500) are required' });
    return;
  }
  try {
    // Reserve a send before contacting Firebase. Concurrent taps and multiple
    // server instances share the same budget. Never store the message here.
    const ref = db.collection(RATE_LIMITS_COLLECTION).doc('admin-broadcast');
    const allowed = await db.runTransaction(async tx => {
      const previous = (await tx.get(ref)).data();
      const now = Date.now();
      const current = previous && now - previous.windowStart < 60_000;
      const count = current ? previous.count : 0;
      if (count >= 5) return false;
      tx.set(ref, { count: count + 1, windowStart: current ? previous.windowStart : now });
      return true;
    });
    if (!allowed) {
      res.status(429).json({ error: 'Broadcast limit reached. Please wait a minute.' });
      return;
    }
    await sendToAllUsers(title, body);
    res.json({ ok: true });
  } catch {
    console.error('[notify] Admin send failed');
    res.status(500).json({ error: 'Failed to send notification' });
  }
}
