import { createHash } from 'crypto';
import { db, messaging } from '../config/firebaseAdmin';

const DEVICE_TOKENS = 'deviceTokens';
const MAX_TITLE = 80;
const MAX_BODY = 500;

/** Every app install subscribes to this topic, so no device tokens are stored. */
export const ALL_USERS_TOPIC = 'all_users';

export function sendToAllUsers(title: string, body: string, checkinDay?: string): Promise<string> {
  return messaging.send({
    topic: ALL_USERS_TOPIC,
    notification: { title, body },
    android: {
      priority: 'high',
      ...(checkinDay && { ttl: 60 * 60 * 1000, notification: { tag: 'checkin-' + checkinDay } }),
    },
  });
}
export function validateNotification(value: unknown): { title: string; body: string } | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as { title?: unknown; body?: unknown };
  const title = typeof data.title === 'string' ? data.title.trim() : '';
  const body = typeof data.body === 'string' ? data.body.trim() : '';
  return title && body && title.length <= MAX_TITLE && body.length <= MAX_BODY ? { title, body } : null;
}

export async function registerDeviceToken(uid: string, token: unknown): Promise<void> {
  if (typeof token !== 'string' || token.length < 20 || token.length > 4096) throw new Error('Invalid device token');
  const id = createHash('sha256').update(token).digest('hex');
  await db.collection(DEVICE_TOKENS).doc(id).set({ uid, token, updatedAt: new Date() }, { merge: true });
}

export async function sendNotificationToAll(notification: { title: string; body: string }): Promise<number> {
  const snap = await db.collection(DEVICE_TOKENS).get();
  const entries = snap.docs.map((doc) => ({ ref: doc.ref, token: doc.data()?.token })).filter((entry) => typeof entry.token === 'string');
  let delivered = 0;
  for (let start = 0; start < entries.length; start += 500) {
    const batch = entries.slice(start, start + 500);
    const result = await messaging.sendEachForMulticast({
      tokens: batch.map((entry) => entry.token as string),
      notification,
      android: { priority: 'high' },
    });
    delivered += result.successCount;
    await Promise.all(result.responses.map((response, index) => {
      const code = response.error?.code;
      return code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token'
        ? batch[index].ref.delete()
        : Promise.resolve();
    }));
  }
  return delivered;
}
