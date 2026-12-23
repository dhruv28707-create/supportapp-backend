import { describe, expect, it, vi } from 'vitest';

const send = vi.hoisted(() => vi.fn().mockResolvedValue('id'));
vi.mock('../src/services/notificationService', () => ({ sendToAllUsers: send }));

import { adminNotifyHandler } from '../src/routes/adminNotify';
import { requireDeveloper } from '../src/middleware/developerMiddleware';

const reply = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn() }) as any;
const body = { title: 'Hi', body: 'There' };

describe('admin account', () => {
  it('only the admin can send', async () => {
    const denied = reply();
    await adminNotifyHandler({ user: { isAdmin: false }, body } as any, denied);
    expect(denied.status).toHaveBeenCalledWith(403);
    expect(send).not.toHaveBeenCalled();
    await adminNotifyHandler({ user: { isAdmin: true }, body } as any, reply());
    expect(send).toHaveBeenCalledWith('Hi', 'There');
  });

  it('is kept out of the developer data and log routes', async () => {
    const res = reply();
    const next = vi.fn();
    await requireDeveloper({ user: { uid: 'a', email: 'a@b.c', developer: true, isAdmin: true } } as any, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});
