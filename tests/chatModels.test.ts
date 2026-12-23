import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { beforeEach, expect, it, vi } from 'vitest';
import { jsonResponse, mockDb, mockFetch, primeAuth, resetAll } from './setup';
import { CHAT_MODELS } from '../src/constants';
import { chatSendHandler } from '../src/routes/chatSend';

// Normal test runs never use real keys or send messages over the network.
const live = process.env.npm_lifecycle_event === 'test:models';
const models = [CHAT_MODELS.primary, CHAT_MODELS.fallback, CHAT_MODELS.final];
const samples = [
  ['Hinglish', 'Bhai, interview mein blank ho gaya. Ab lag raha hai sabko disappoint kar diya.'],
  ['Gujlish', 'Bhai, aaje friends mane bolavya vagar movie jova gaya. Mane left out lage chhe, advice nathi joiti.'],
];
const keys: Record<string, string> = {};
if (live) {
  const dotenv = await vi.importActual<typeof import('dotenv')>('dotenv');
  const file = existsSync('.env') ? dotenv.parse(readFileSync('.env')) : {};
  for (const key of ['GROQ_API_KEY', 'OPENROUTER_API_KEY']) {
    keys[key] = process.env[key] || file[key];
    if (!keys[key] || /redacted|sensitive|hidden|placeholder/i.test(keys[key])) {
      throw new Error('A usable ' + key + ' is required for npm run test:models.');
    }
  }
  vi.unstubAllGlobals();
}
const providerFetch = globalThis.fetch;

beforeEach(() => {
  resetAll();
  primeAuth('u1');
  vi.stubEnv('PRIMARY_BASE_URL', '');
  vi.stubEnv('PRIMARY_API_KEY', '');
  vi.stubGlobal('fetch', mockFetch);
});

// Run through the real chat handler, measuring the SSE text the app would see.
async function stream(message: string) {
  const start = performance.now();
  let firstMs: number | undefined;
  let text = '';
  let reply: string | undefined;
  const res = Object.assign(new EventEmitter(), {
    writeHead: vi.fn(),
    end: vi.fn(),
    write(frame: string) {
      if (!frame.startsWith('data: {')) return;
      const event = JSON.parse(frame.slice(6));
      if (event.token) {
        firstMs ??= Math.round(performance.now() - start);
        text += event.token;
      }
      if (event.done) reply = event.reply;
    },
  });
  const req = { user: { uid: 'u1' }, query: { stream: '1' }, headers: {},
    body: { message, personality: 'Brother' } };
  await chatSendHandler(req as never, res as never);
  expect(res.end).toHaveBeenCalledOnce();
  expect(reply).toBeTruthy();
  expect(text).toEqual(reply);
  expect(mockDb.get('subscriptions/u1')?.messageCount).toBe(1);
  return { firstMs, totalMs: Math.round(performance.now() - start), text };
}

it.skipIf(live)('moves to the next model after a stalled primary reaches its timeout', async () => {
  vi.useFakeTimers();
  try {
    mockFetch.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('timed out')), { once: true });
    })).mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n'));
    const pending = stream(samples[1][1]);
    await vi.advanceTimersByTimeAsync(8999);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).text).toBe('fixture');
    expect(mockFetch.mock.calls.map(([, init]) => JSON.parse(init.body).model)).toEqual(models.slice(0, 2));
  } finally {
    vi.useRealTimers();
  }
});

for (const [language, message] of samples) {
  for (const [index, model] of models.entries()) {
    it((live ? 'live ' : 'simulated ') + language + ' through ' + model, async () => {
      const seen: string[] = [];
      mockFetch.mockImplementation(async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        seen.push(body.model);
        if (body.model !== model) return jsonResponse({}, 503);
        if (!live) return new Response('data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n');
        const router = model === CHAT_MODELS.fallback;
        const endpoint = router ? 'https://openrouter.ai/api/v1/chat/completions'
          : 'https://api.groq.com/openai/v1/chat/completions';
        if (url !== endpoint) throw new Error('Unexpected provider URL');
        const key = keys[router ? 'OPENROUTER_API_KEY' : 'GROQ_API_KEY'];
        const headers = new Headers(init.headers);
        headers.set('Authorization', 'Bearer ' + key);
        return providerFetch(endpoint, { ...init, headers, redirect: 'error' });
      });
      const result = await stream(message);
      expect(seen).toEqual(models.slice(0, index + 1));
      for (const [, init] of mockFetch.mock.calls) {
        const body = JSON.parse(init.body);
        expect(body.messages[0].content).toContain('Hinglish or Gujlish');
        expect(body.messages.at(-1)).toEqual({ role: 'user', content: message });
      }
      if (live) {
        console.log(JSON.stringify({ language, model, message, ...result }));
        expect(result.text).not.toMatch(/[\u0900-\u097f\u0a80-\u0aff]/u);
      }
    });
  }
}
