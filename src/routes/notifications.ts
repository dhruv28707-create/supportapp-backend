import { Request, Response } from 'express';
import { AuthenticatedRequest } from '../middleware/authMiddleware';
import { registerDeviceToken, sendNotificationToAll, validateNotification } from '../services/notificationService';

export async function registerDeviceHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    await registerDeviceToken(req.user!.uid, req.body?.token);
    res.status(204).end();
  } catch {
    res.status(400).json({ error: 'Invalid device token' });
  }
}

export async function developerBroadcastHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const notification = validateNotification(req.body);
  if (!notification) {
    res.status(400).json({ error: 'Notification title (80 characters) and message (500 characters) are required.' });
    return;
  }
  const delivered = await sendNotificationToAll(notification);
  res.json({ delivered });
}

export async function dailyNotificationHandler(req: Request, res: Response): Promise<void> {
  const expected = process.env.CRON_SECRET;
  if (!expected || req.headers.authorization !== `Bearer ${expected}`) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const delivered = await sendNotificationToAll({
    title: 'How are you feeling today?',
    body: 'If anything is on your mind, SafeSpace is here whenever you want to share.'
  });
  res.json({ delivered });
}
