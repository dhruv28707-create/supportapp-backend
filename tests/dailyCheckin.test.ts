import { describe, expect, it, vi } from 'vitest';

const send = vi.hoisted(() => vi.fn().mockResolvedValue('id'));
vi.mock('../src/services/notificationService', () => ({ sendToAllUsers: send }));

import { dailyCheckinHandler } from '../src/routes/dailyCheckin';

const run = async (authorization?: string) => {
  const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  await dailyCheckinHandler({ headers: { authorization } } as any, res);
  return res;
};

describe('daily check-in cron', () => {
  it('sends only with the cron secret', async () => {
    process.env.CRON_SECRET = 's';
    expect((await run('Bearer wrong')).status).toHaveBeenCalledWith(401);
    expect(send).not.toHaveBeenCalled();
    await run('Bearer s');
    expect(send).toHaveBeenCalledTimes(1);
  });
});
