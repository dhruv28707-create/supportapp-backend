import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { primeAuth, authHeader, resetAll, mockFetch, mockDb } from './setup';
import * as eligibility from '../src/services/ageEligibilityService';
import * as plans from '../src/services/messageService';

const { createApp } = await import('../src/app');
const app = createApp();

beforeEach(() => {
  resetAll();
});

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  async function* gen() {
    for (const c of chunks) yield encoder.encode(c);
  }
  return {
    ok: true,
    status: 200,
    json: async () => ({}),
    body: gen(),
  } as unknown as Response;
}

describe('streaming smoke', () => {
  it('starts the plan read during eligibility but never starts AI or a trial on denial', async () => {
    primeAuth('u1');
    const lookup = vi.spyOn(plans, 'getPlanState');
    let lookupStarted = false;
    const gate = vi.spyOn(eligibility, 'hasAdultEligibility').mockImplementationOnce(async () => {
      lookupStarted = lookup.mock.calls.length === 1;
      return false;
    });
    try {
      const res = await request(app)
        .post('/api/chat?stream=1')
        .set(authHeader())
        .send({ message: 'hi', personality: 'Brother' });
      expect(lookupStarted).toBe(true);
      expect(res.status).toBe(403);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(mockDb.get('subscriptions/u1')).toBeUndefined();
    } finally {
      gate.mockRestore();
      lookup.mockRestore();
    }
  });

  it('keeps the first token separate, batches bursts losslessly and stops at DONE', async () => {
    primeAuth('u1');
    const parts = ['Hey', ' 👋', ' kya', ' haal', ' hai', '?', '\n', 'હું', ' અહીં', ' છું.'];
    const delta = (content: string) =>
      'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n';
    mockFetch.mockResolvedValue(
      sseResponse([parts.map(delta).join(''), 'data: [DONE]\n\n', delta('unexpected')])
    );
    const res = await request(app)
      .post('/api/chat/send')
      .set(authHeader())
      .set('Accept', 'text/event-stream')
      .send({ message: 'hi', personality: 'Brother' });
    const frames = res.text.split('\n\n').filter(line => line.startsWith('data: {'));
    const events = frames.map(line => JSON.parse(line.slice(6)));
    expect(events[0]).toEqual({ token: parts[0] });
    expect(events[1]).toEqual({ token: parts.slice(1).join('') });
    expect(events[2]).toMatchObject({ done: true, reply: parts.join('') });
    expect(res.text).not.toContain('unexpected');
    expect(res.text.endsWith('data: [DONE]\n\n')).toBe(true);
  });

  it('streams tokens then done event with quota consumed', async () => {
    primeAuth('u1');
    mockFetch.mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"content":"hel"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
        'data: [DONE]\n\n',
      ])
    );
    const res = await request(app)
      .post('/api/chat?stream=1')
      .set(authHeader())
      .set('Accept', 'text/event-stream')
      .send({ message: 'hi', personality: 'Brother' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.text).toContain('"token":"hel"');
    expect(res.text).toContain('"token":"lo"');
    expect(res.text).toContain('"done":true');
    expect(res.text).toContain('hello');
    expect(res.text).toContain('[DONE]');
    // Quota accounting rides in the background after the stream ends.
    await vi.waitFor(() => {
      expect(mockDb.get('subscriptions/u1')?.messageCount).toBe(1);
    });
  });

  it('does not forward a control token split across streamed chunks', async () => {
    primeAuth('u1');
    mockFetch.mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"content":"Baki sab kaam"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":" ho jayega.<|end"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"oftext|>Okay! Morse code?"}}]}\n\n',
      ])
    );

    const res = await request(app)
      .post('/api/chat?stream=1')
      .set(authHeader())
      .send({ message: 'Fir baki sab manage kese hoga', personality: 'Brother' });

    expect(res.status).toBe(200);
    expect(res.text).toContain('Baki sab kaam ho jayega.');
    expect(res.text).not.toContain('<|endoftext|>');
    expect(res.text).not.toContain('Morse code');
  });

  it('sends error event when all providers fail', async () => {
    primeAuth('u1');
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: { message: 'down' } }),
      body: null,
    } as unknown as Response);
    const res = await request(app)
      .post('/api/chat?stream=1')
      .set(authHeader())
      .send({ message: 'hi', personality: 'Brother' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('ai_upstream_error');
  });
});
