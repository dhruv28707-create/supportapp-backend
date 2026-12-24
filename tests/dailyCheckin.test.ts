import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { mockMessaging, resetAll } from './setup';
import { send } from '@vercel/queue';
import { CHECKIN_TOPIC, checkinTime, deliverDailyCheckin } from '../src/routes/dailyCheckin';
import app from '../src/app';
import { readFileSync } from 'node:fs';

vi.mock('@vercel/queue', () => ({ send: vi.fn() }));
const day = '2026-12-24';
const path = '/api/cron/daily-checkin';
const run = () => request(app).get(path).set('Authorization', 'Bearer fixture');
const at = (time: string) => vi.spyOn(Date, 'now').mockReturnValue(Date.parse(day + 'T' + time + 'Z'));

describe('daily check-in cron', () => {
  beforeEach(() => {
    resetAll();
    vi.mocked(send).mockReset();
    vi.stubEnv('CRON_SECRET', 'fixture');
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it('wires the early producer and the private worker to the same queue', () => {
    const config = JSON.parse(readFileSync('vercel.json', 'utf8'));
    expect(config.crons).toContainEqual({ path, schedule: '0 11 * * *' });
    expect(config.functions['api/checkin-worker.ts'].experimentalTriggers[0].topic).toBe(CHECKIN_TOPIC);
    expect(checkinTime(Date.parse('2026-12-31T19:00:00Z')).day).toBe('2027-01-01');
  });

  it('refuses missing or wrong credentials', async () => {
    expect((await request(app).get(path)).status).toBe(401);
    expect((await request(app).get(path).set('Authorization', 'Bearer invalid')).status).toBe(401);
    vi.stubEnv('CRON_SECRET', '');
    expect((await run()).status).toBe(401);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([['11:00:00', 5400], ['11:59:59', 1801], ['12:30:00', 0]] as const)(
    'schedules for 18:00 IST when invoked at %s UTC', async (time, delaySeconds) => {
      at(time);
      const response = await run();
      expect(response.status).toBe(202);
      expect(response.body.scheduledFor).toBe(day + 'T18:00:00+05:30');
      expect(send).toHaveBeenCalledWith(CHECKIN_TOPIC, { day }, expect.objectContaining({
        delaySeconds, idempotencyKey: 'checkin-' + day,
      }));
      expect(mockMessaging.send).not.toHaveBeenCalled();
    });

  it('never delivers early or replays a stale reminder', async () => {
    at('12:29:59');
    await expect(deliverDailyCheckin({ day })).rejects.toThrow('not due');
    at('12:30:00');
    await deliverDailyCheckin({ day: '2026-12-23' });
    at('12:45:00');
    await deliverDailyCheckin({ day });
    expect((await run()).body.skipped).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
    expect(mockMessaging.send).not.toHaveBeenCalled();
  });

  it('sends once to the same topic as admin broadcasts, including concurrent retries', async () => {
    at('12:30:00');
    await Promise.allSettled([deliverDailyCheckin({ day }), deliverDailyCheckin({ day })]);
    await deliverDailyCheckin({ day });
    expect(mockMessaging.send).toHaveBeenCalledTimes(1);
    expect(mockMessaging.send).toHaveBeenCalledWith(expect.objectContaining({ topic: 'all_users' }));
  });

  it('reports queue errors and permits a retry after Firebase rejects a send', async () => {
    at('12:30:00');
    vi.mocked(send).mockRejectedValueOnce(new Error('queue failure'));
    expect((await run()).status).toBe(503);
    mockMessaging.send.mockRejectedValueOnce(new Error('temporary error'));
    await expect(deliverDailyCheckin({ day })).rejects.toThrow('Retry');
    await deliverDailyCheckin({ day });
    expect(mockMessaging.send).toHaveBeenCalledTimes(2);
  });
});
