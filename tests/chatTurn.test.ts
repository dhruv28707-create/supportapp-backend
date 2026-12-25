import { beforeEach, expect, it, vi } from 'vitest';
import request from 'supertest';
import { authHeader, jsonResponse, mockDb, mockFetch, primeAuth, resetAll } from './setup';
import { createApp } from '../src/app';
import { DEFAULT_PLAN, PLAN_CONFIG } from '../src/constants';

const app = createApp();
const turn = { message: 'How are you?', turnId: 'turn-001', threadId: 'thread-001' };
const send = (body = turn, stream = false) => request(app)
  .post('/api/chat' + (stream ? '?stream=1' : '')).set(authHeader()).send(body);
const answer = () => jsonResponse({ choices: [{ message: { content: 'Here with you.' } }] });
const count = () => mockDb.get('subscriptions/u1')?.messageCount;

beforeEach(() => {
  resetAll();
  primeAuth('u1');
});

it('replays the last allowance after a lost stream completion without another charge', async () => {
  const limit = PLAN_CONFIG[DEFAULT_PLAN].limit;
  mockDb.set('subscriptions/u1', { plan: DEFAULT_PLAN, trialUsed: true, lastResetAt: Date.now(),
    messageCount: limit - 1 }, false);
  const math = { ...turn, message: '987654*123456' };
  const first = await send(math, true);
  expect(first.text).toContain('"historySaved":true');
  expect(count()).toBe(limit);
  const retry = await send(math, true);
  expect(retry.body.reply).toBe('121,931,812,224');
  expect(count()).toBe(limit);
  expect(mockDb.get('users/u1/conversations/thread-001')?.messageCount).toBe(1);
  expect((await send({ ...math, turnId: 'turn-002' })).status).toBe(429);
});

it('overlapping requests share one generation, one reply and one charge', async () => {
  let finish!: () => void;
  mockFetch.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(answer()); }));
  const pending = send().then(res => res.body);
  await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
  const second = await send();
  finish();
  expect(second.body.code).toBe('turn_pending');
  expect((await pending).reply).toBe('Here with you.');
  expect((await send()).body.reply).toBe('Here with you.');
  expect((await send({ ...turn, message: 'different' })).body.code).toBe('turn_conflict');
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(count()).toBe(1);
});

it('allows another attempt after upstream failure, and rejects unsafe document paths', async () => {
  expect((await send({ ...turn, threadId: 'bad/path' })).status).toBe(400);
  mockFetch.mockRejectedValue(new Error('offline'));
  expect((await send()).status).toBe(503);
  mockFetch.mockResolvedValue(answer());
  expect((await send()).status).toBe(200);
  expect(count()).toBe(1);
});

it('keeps Stranger content out of the database including on recovery', async () => {
  mockDb.set('subscriptions/u1', { plan: 'ultimate', lastResetAt: Date.now(),
    expiresAt: Date.now() + 86400000, messageCount: 0 }, false);
  const anon = () => request(app).post('/api/chat').set(authHeader()).send({
    personality: 'Stranger', turnId: turn.turnId, message: turn.message,
  });
  mockFetch.mockImplementation(async () => answer());
  expect((await anon()).body.noHistory).toBe(true);
  expect((await anon()).body.noHistory).toBe(true);
  expect((await anon()).status).toBe(409);
  expect(count()).toBe(1);
  const stored = JSON.stringify([...mockDb.entries()]);
  expect(stored).not.toContain(turn.message);
  expect(stored).not.toContain('Here with you.');
});
