import { describe, expect, it, vi } from 'vitest';

import { mockMessaging } from './setup';

import { adminNotifyHandler } from '../src/routes/adminNotify';
import { requireDeveloper } from '../src/middleware/developerMiddleware';

const reply = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn() });
const body = { title: 'Hi', body: 'There' };

describe('admin account', () => {
  it('only the admin can send', async () => {
    const denied = reply();
    await adminNotifyHandler({ user: { isAdmin: false }, body } as never, denied as never);
    expect(denied.status).toHaveBeenCalledWith(403);
    expect(mockMessaging.send).not.toHaveBeenCalled();
    await adminNotifyHandler({ user: { isAdmin: true }, body } as never, reply() as never);
    expect(mockMessaging.send).toHaveBeenCalledWith(
      expect.objectContaining({ topic: 'all_users', notification: body })
    );
  });

  it('is kept out of the developer data and log routes', async () => {
    const res = reply();
    const next = vi.fn();
    await requireDeveloper({ user: { uid: 'a', email: 'a@b.c', developer: true, isAdmin: true } } as never, res as never, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});
