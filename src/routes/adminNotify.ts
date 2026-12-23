import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/authMiddleware';
import { sendToAllUsers } from '../services/notificationService';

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
    await sendToAllUsers(title, body);
    res.json({ ok: true });
  } catch (error) {
    console.error('[notify] Admin send failed:', error);
    res.status(500).json({ error: 'Failed to send notification' });
  }
}
