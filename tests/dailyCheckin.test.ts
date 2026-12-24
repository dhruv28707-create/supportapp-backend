import { describe, expect, it, vi } from 'vitest';

import { mockMessaging } from './setup';

import { dailyCheckinHandler } from '../src/routes/dailyCheckin';

const run = async (authorization?: string) => {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  await dailyCheckinHandler({ headers: { authorization } } as never, res as never);
  return res;
};

describe('daily check-in cron', () => {
  it('sends only with the cron secret', async () => {
    process.env.CRON_SECRET = 's';
    expect((await run('Bearer wrong')).status).toHaveBeenCalledWith(401);
    expect(mockMessaging.send).not.toHaveBeenCalled();
    await run('Bearer s');
    expect(mockMessaging.send).toHaveBeenCalledTimes(1);
    expect(mockMessaging.send).toHaveBeenCalledWith(expect.objectContaining({ topic: 'all_users' }));
  });
});
