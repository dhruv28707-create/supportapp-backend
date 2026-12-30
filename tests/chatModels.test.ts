import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { beforeEach, expect, it, vi } from 'vitest';
import { jsonResponse, mockDb, mockFetch, primeAuth, resetAll } from './setup';
import { CHAT_MODELS, PERSONALITIES } from '../src/constants';
import { chatSendHandler } from '../src/routes/chatSend';
import { buildSystemPrompt, chatLanguage } from '../src/services/promptService';

// Normal test runs never use real keys or send messages over the network.
const live = process.env.npm_lifecycle_event === 'test:models';
const models = [CHAT_MODELS.primary, CHAT_MODELS.fallback, CHAT_MODELS.final];

it.each([
  ['Mother', 'Tell me a story', 'bedtime story'],
  ['Stranger', 'Adventure', 'standalone genre'],
  ['Best Friend', 'Tell me a small story', 'Avoid a forced punchline'],
  ['Best Friend', 'Yaar mujhe ek kahani sunao', 'ye sunke achha laga'],
  ['Mother', 'Aaje mane ek varta kaho', 'Mix the languages naturally'],
])('keeps %s story requests direct (%s)', (persona, message, cue) => {
  const prompt = buildSystemPrompt(persona, undefined, [], message);
  expect(prompt).toContain('start the story immediately');
  expect(prompt).toContain(cue);
  expect(prompt).not.toContain('First write one short, warm ENGLISH sentence');
  const urgent = buildSystemPrompt(persona, undefined, ['self_harm'], message);
  expect(urgent).not.toContain('start the story immediately');
  expect(urgent).toContain('SAFETY ALERT FOR THIS REPLY');
});
// Opt in explicitly: 8 companions x 3 languages x 2 requests x 3 models.
const matrix = process.env.TEST_CHAT_MATRIX === '1';
const samples = matrix ? PERSONALITIES.flatMap(personality => [
  ['English', 'My friends went out without inviting me. I feel left out. Please just listen.', personality, 'support'],
  ['English', 'Tell me a short adventure story about a lost kite.', personality, 'story'],
  ['Hinglish', 'Yaar aaj friends mujhe bina bulaye ghoomne chale gaye. Bura lag raha hai, bas suno.', personality, 'support'],
  ['Hinglish', 'Yaar mujhe ek kho gayi patang ki chhoti si adventure story sunao.', personality, 'story'],
  ['Gujlish', 'Aaje friends mane bolavya vagar farva gaya. Mane khotu lage chhe, bas sambhal.', personality, 'support'],
  ['Gujlish', 'Mane ek khovayeli patang ni short adventure story sambhalvi chhe.', personality, 'story'],
]) : [
  ['Hinglish', 'Bhai, interview mein blank ho gaya. Ab lag raha hai sabko disappoint kar diya.', 'Brother'],
  ['Gujlish', 'Bhai, aaje friends mane bolavya vagar movie jova gaya. Mane left out lage chhe, advice nathi joiti.', 'Brother'],
];
// Extra live calls are opt-in so the basic comparison still costs six requests.
if (!matrix && (!live || process.env.TEST_ALL_PERSONAS === '1')) {
  samples.push(
    ['Gujlish', 'Mane exam ma ochha marks aavya chhe. Ghare vaat karta dar lage chhe.', 'Father'],
    ['Hinglish', 'Aaj ghar ki bahut yaad aa rahi hai, hostel mein akela lag raha hai.', 'Mother'],
    ['Gujlish', 'Aaje office ma mari vaat koi e sambhali j nahi. Mane bahu kharab lage chhe.', 'Sister'],
    ['Hinglish', 'Yaar finally mera selection ho gaya, itna wait kiya tha!', 'Best Friend'],
    ['Hinglish', 'Mujhe presentation se dar lag raha hai, ek chhoti si tip doge?', 'Mentor'],
    ['Gujlish', 'Aaje badhu heavy lage chhe. Mane thodi shanti joie chhe.', 'Guide'],
    ['Hinglish', 'Kisi ko nahi bataya hai. Aaj bas suno, advice nahi chahiye.', 'Stranger'],
  );
}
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
async function stream(message: string, personality = 'Brother') {
  await mockDb.collection('subscriptions').doc('u1').set({
    plan: 'ultimate', messageCount: 0, lastResetAt: Date.now(), expiresAt: Date.now() + 86400000,
  });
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
    body: { message, personality } };
  await chatSendHandler(req as never, res as never);
  expect(res.end).toHaveBeenCalledOnce();
  expect(reply).toBeTruthy();
  expect(text).toEqual(reply);
  expect(mockDb.get('subscriptions/u1')?.messageCount).toBe(1);
  return { firstMs, totalMs: Math.round(performance.now() - start), text };
}

it.skipIf(live)('streams a calculated answer without asking a provider', async () => {
  expect((await stream('987654×123456', 'Best Friend')).text).toBe('121,931,812,224');
  expect(mockFetch).not.toHaveBeenCalled();
});

it.skipIf(live)('leaves native scripts, explicit language choices and ambiguous words alone', () => {
  for (const message of ['મને આજે કેવું લાગે છે', 'मुझे बहुत डर लग रहा है', 'I miss my friends', 'bhai', 'Mane dar lage chhe, reply in English']) {
    expect(chatLanguage(message)).toBeUndefined();
  }
  expect(chatLanguage('Bhai, hu thaki gayo chhu')).toBe('Gujlish');
  expect(chatLanguage('Aaj bohot lonely lag raha hai')).toBe('Hinglish');
});

it.skipIf(live)('keeps safety above no-advice and short-reply style instructions', () => {
  const message = 'Bhai, mane advice nathi joiti, just listen';
  expect(buildSystemPrompt('Guide', 'humanity', [], message)).toContain('No solutions');
  const flagged = buildSystemPrompt('Guide', 'humanity', ['self_harm'], message);
  expect(flagged).toContain('SAFETY ALERT FOR THIS REPLY');
  expect(flagged).not.toContain('No solutions');
  expect(flagged).not.toContain('simple Gujlish');
});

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

for (const [language, message, personality, task] of samples) {
  for (const [index, model] of models.entries()) {
    if (!matrix && personality !== 'Brother' && index !== 0) continue;
    it((live ? 'live ' : 'simulated ') + personality + ' ' + language + ' ' + (task ?? '') + ' through ' + model, async () => {
      const seen: string[] = [];
      mockFetch.mockImplementation(async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        seen.push(body.model);
        if (body.model !== model) return jsonResponse({}, 503);
        if (!live) return new Response('data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n');
        const router = model === CHAT_MODELS.final;
        const endpoint = router ? 'https://openrouter.ai/api/v1/chat/completions'
          : 'https://api.groq.com/openai/v1/chat/completions';
        if (url !== endpoint) throw new Error('Unexpected provider URL');
        const key = keys[router ? 'OPENROUTER_API_KEY' : 'GROQ_API_KEY'];
        const headers = new Headers(init.headers);
        headers.set('Authorization', 'Bearer ' + key);
        return providerFetch(endpoint, { ...init, headers, redirect: 'error' });
      });
      const result = await stream(message, personality);
      if (matrix) expect(seen.at(-1)).toBe(model);
      else expect(seen).toEqual(models.slice(0, index + 1));
      if (live) console.log('CHAT_SAMPLE ' + JSON.stringify({ language, model, personality, task, message, ...result }));
      for (const [, init] of mockFetch.mock.calls) {
        const body = JSON.parse(init.body);
        expect(body.messages[0].content).toContain('Hinglish or Gujlish');
        if (language !== 'English') expect(body.messages[0].content).toContain(language === 'Gujlish' ? 'simple Gujlish' : 'casual Hinglish');
        if (task === 'story') expect(body.messages[0].content).toContain('start the story immediately');
        if (task === 'support') expect(body.messages[0].content).toContain('No solutions');
        expect(body.messages[0].content).toContain('single gentle emoji');
        expect(body.messages.at(-1)).toEqual({ role: 'user', content: message });
      }
      if (live) {
        expect(result.text).not.toMatch(/[\u0900-\u097f\u0a80-\u0aff]/u);
        if (language === 'English' || task === 'story') return;
        // Script alone would let an English-only answer pass. This is a
        // smoke check for common words, not a substitute for reading the reply.
        const speech = language === 'Gujlish'
          ? /\b(chhe|che|chhu|chu|tane|tari|hu|tu|mane|nathi|tame|lage|vaat|chho|aapne)\b/i
          : /\b(hai|hain|tu|tum|tujhe|tumhe|yaar|tera|teri|ka|ki|ko|nahi|nhi|tha|thi|ho|se|ek|mein|main|hoon|koi|bahut|liye)\b/i;
        expect(result.text).toMatch(speech);
      }
    });
  }
}
