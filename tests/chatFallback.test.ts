import { beforeEach, expect, it, vi } from 'vitest';
import request from 'supertest';
import { authHeader, jsonResponse, mockDb, mockFetch, primeAuth, resetAll } from './setup';

const { createApp } = await import('../src/app');
const app = createApp();
const order = ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'nvidia/nemotron-3.5-lightning:free'];
const chat = (stream = false) => request(app)
  .post(stream ? '/api/chat?stream=1' : '/api/chat')
  .set(authHeader())
  .send({ message: 'Aaj thoda low feel ho raha hai', personality: 'Brother' });
const models = () => mockFetch.mock.calls.map(([, init]) => JSON.parse(init.body).model);
const answer = () => jsonResponse({ choices: [{ message: { content: 'Batao, kya hua?' } }] });
const token = 'data: {"choices":[{"delta":{"content":"Batao, kya hua?"}}]}\n\n';

beforeEach(() => {
  resetAll();
  primeAuth('u1');
});

it('does not start backup requests on primary success', async () => {
  mockFetch.mockResolvedValue(answer());
  expect((await chat()).status).toBe(200);
  expect(models()).toEqual(order.slice(0, 1));
});

it('stops at GPT-OSS on the first successful fallback', async () => {
  mockFetch.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(answer());
  expect((await chat()).body.reply).toBe('Batao, kya hua?');
  expect(models()).toEqual(order.slice(0, 2));
});

it('retries rate limits and empty answers with the same conversation, charging once', async () => {
  mockFetch.mockResolvedValueOnce(jsonResponse({}, 429))
    .mockResolvedValueOnce(jsonResponse({ choices: [] }))
    .mockResolvedValueOnce(answer());
  expect((await chat()).body.reply).toBe('Batao, kya hua?');
  expect(models()).toEqual(order);
  const requests = mockFetch.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(requests[1].messages).toEqual(requests[0].messages);
  expect(requests[2].messages).toEqual(requests[0].messages);
  expect(requests[0].messages[0].content).toMatch(/Current date and time in India: .* IST/);
  expect(requests[0].reasoning_effort).toBe('none');
  expect(requests[1].reasoning_effort).toBe('low');
  expect(requests[2].reasoning).toEqual({ enabled: false });
  expect(mockFetch.mock.calls.map(([url]) => new URL(url).hostname))
    .toEqual(['api.groq.com', 'api.groq.com', 'openrouter.ai']);
  await vi.waitFor(() => expect(mockDb.get('subscriptions/u1')?.messageCount).toBe(1));
});

it('recalculates a disputed answer in JSON and charges once', async () => {
  const res = await request(app).post('/api/chat').set(authHeader()).send({
    message: 'Galat', messages: [
      { role: 'user', content: '987654×123456' },
      { role: 'assistant', content: '121,932,733,824' },
      { role: 'user', content: 'Ye galat jawab hai' },
      { role: 'assistant', content: '121,932,733,824' },
    ],
  });
  expect(res.body.reply).toBe('987654×123456 = 121,931,812,224');
  expect(mockFetch).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(mockDb.get('subscriptions/u1')?.messageCount).toBe(1));
});

it('keeps recent safety concerns on the support path', async () => {
  mockFetch.mockResolvedValue(answer());
  await request(app).post('/api/chat').set(authHeader()).send({
    message: '3*4', messages: [{ role: 'user', content: 'I want to kill myself' }],
  });
  expect(JSON.parse(mockFetch.mock.calls[0][1].body).messages[0].content).toContain('SAFETY ALERT');
});

it('streams Nemotron after two failures and charges once', async () => {
  mockFetch.mockResolvedValueOnce(jsonResponse({}, 503))
    .mockResolvedValueOnce(new Response('data: {"error":{"code":429}}\n\n'))
    .mockResolvedValueOnce(new Response(token + 'data: [DONE]\n\n'));
  const res = await chat(true);
  expect(models()).toEqual(order);
  expect(res.text).toContain('"done":true,"reply":"Batao, kya hua?"');
  expect(mockDb.get('subscriptions/u1')?.messageCount).toBe(1);
});

it('does not mix a second answer into an interrupted stream', async () => {
  mockFetch.mockResolvedValueOnce(new Response(token + 'data: {"error":{"code":500}}\n\n'));
  const res = await chat(true);
  expect(models()).toEqual(order.slice(0, 1));
  expect(res.text).toContain('ai_upstream_error');
  expect(res.text).not.toContain('"done":true');
});

it('skips both Groq models when their key is missing', async () => {
  vi.stubEnv('GROQ_API_KEY', '');
  mockFetch.mockResolvedValueOnce(answer());
  expect((await chat()).status).toBe(200);
  expect(models()).toEqual([order[2]]);
});
