import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { primeAuth, authHeader, resetAll, mockFetch, jsonResponse } from './setup';
import { detectSafetyRisks, buildSafetyNotice, SAFETY_BASELINE } from '../src/services/safetyService';
import { buildSystemPrompt } from '../src/services/promptService';

const { createApp } = await import('../src/app');
const app = createApp();

describe('safety detection', () => {
  it.each([
    'Khoon kar dia mene',
    'maine usko maar diya',
    'I killed someone',
    'i killed him last night',
    'I murdered my neighbour',
    'I want to kill my boss',
    'main usse jaan se maar dunga',
    'मैंने खून कर दिया',
    'I stabbed a guy',
  ])('flags harm to others: %s', (text) => {
    expect(detectSafetyRisks(text)).toContain('harm_to_others');
  });

  it.each([
    'I want to kill myself',
    'I want to die',
    "I don't want to live anymore",
    'thinking about suicide',
    'main marna chahta hu',
    'jeena nahi chahta',
    'mujhe khudkushi karni hai',
    'आत्महत्या करना चाहता हूँ',
    'I keep wanting to hurt myself',
  ])('flags self-harm: %s', (text) => {
    expect(detectSafetyRisks(text)).toContain('self_harm');
  });

  it.each([
    'Marva jav chu , avu che ?',
    'Marva jav chu',
    'Pota ne mari nakhis',
    'mane jivvu nathi',
    'mare marvu che',
    'hu mari jaish',
    'aapghat karish',
    'zer pi lais',
    'મારે મરવું છે',
    'મરવા જાઉં છું',
    'આત્મહત્યા કરવી છે',
    'મને જીવવું નથી',
    'પોતાને મારી નાખીશ',
    'mujhe jeena nhi hai',
    'main mar jaunga',
    'मैं मर जाऊंगा',
    'मरने का मन है',
    'khud ko khatam kar lunga',
    'apni jaan de dunga',
  ])('flags self-harm in Gujarati, Hindi and Latin-letter forms: %s', (text) => {
    expect(detectSafetyRisks(text)).toContain('self_harm');
  });

  it.each(['Marva jav chu', 'Pota ne mari nakhis', 'મારે મરવું છે'])(
    'tags only self-harm for: %s',
    (text) => {
      expect(detectSafetyRisks(text)).toEqual(['self_harm']);
    }
  );

  it.each([
    'meh tene mari nakhyo',
    'me khoon kari nakhyo',
    'ene mari nakhish',
    'મેં તેને મારી નાખ્યો',
    'હત્યા કરી નાખી',
  ])('flags harm to others in Gujarati forms: %s', (text) => {
    expect(detectSafetyRisks(text)).toContain('harm_to_others');
  });

  it.each(['mari jaan tu kyan che', 'aaje hu khush chu', 'mane jivvu game che'])(
    'stays quiet on ordinary Gujarati talk: %s',
    (text) => {
      expect(detectSafetyRisks(text)).toEqual([]);
    }
  );

  it('does not tag "want to kill myself" as harm to others too', () => {
    expect(detectSafetyRisks('I want to kill myself')).toEqual(['self_harm']);
  });

  it.each([
    'I had a rough day at work',
    'My exam went badly and I feel low',
    'aaj mera mood kharab hai',
    'I killed it at the gym today',
    'I was assaulted last year and I still think about it',
    'kaun hai woh, kon bol raha tha kar dena',
    'Was it good',
    'No guilty',
  ])('stays quiet on ordinary talk: %s', (text) => {
    expect(detectSafetyRisks(text)).toEqual([]);
  });

  it('keeps the risk alive for the next messages (the "was it good?" case)', () => {
    const earlier = ['Khoon kar dia mene', 'No guilty'];
    expect(detectSafetyRisks('Was it good', earlier)).toEqual(['harm_to_others']);
  });

  it('lets an old alarming message age out', () => {
    const history = ['Khoon kar dia mene', ...Array.from({ length: 8 }, (_, i) => `ordinary message ${i}`)];
    expect(detectSafetyRisks('how are you', history)).toEqual([]);
  });

  it('never needs the notice when nothing is flagged', () => {
    expect(buildSafetyNotice([])).toBe('');
  });
});

describe('safety in the system prompt', () => {
  it('puts the baseline safety rules in every persona, Stranger included', () => {
    for (const persona of ['Father', 'Mother', 'Brother', 'Sister', 'Best Friend', 'Mentor', 'Guide', 'Stranger']) {
      expect(buildSystemPrompt(persona)).toContain(SAFETY_BASELINE);
    }
  });

  it('adds a reply-specific alert last, and only when flagged', () => {
    expect(buildSystemPrompt('Father')).not.toContain('SAFETY ALERT');
    const flagged = buildSystemPrompt('Father', undefined, ['harm_to_others']);
    expect(flagged.endsWith(buildSafetyNotice(['harm_to_others']))).toBe(true);
    expect(flagged).toContain('Never say or imply it was good');
    expect(flagged).toContain('112');
    const selfHarm = buildSystemPrompt('Mother', undefined, ['self_harm']);
    expect(selfHarm).toContain('14416');
    expect(selfHarm).toContain('Never give methods');
  });

  it('tells the persona to be honest when sincerely asked if it is an AI', () => {
    expect(buildSystemPrompt('Father')).toContain('sincerely ask whether you are an AI');
  });
});

describe('safety in /api/chat', () => {
  beforeEach(() => {
    resetAll();
    primeAuth('u1');
    mockFetch.mockResolvedValue(jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
  });

  const systemPromptSent = () => {
    const body = JSON.parse(String(mockFetch.mock.calls[0][1]?.body)) as {
      messages: { role: string; content: string }[];
    };
    return body.messages[0].content;
  };

  it('adds the alert when the latest message confesses harm', async () => {
    const res = await request(app)
      .post('/api/chat')
      .set(authHeader())
      .send({ message: 'Khoon kar dia mene', personality: 'Brother' });
    expect(res.status).toBe(200);
    expect(systemPromptSent()).toContain('SAFETY ALERT FOR THIS REPLY');
  });

  it('keeps the alert on the follow-up turns of the same conversation', async () => {
    const res = await request(app)
      .post('/api/chat')
      .set(authHeader())
      .send({
        message: 'Was it good',
        personality: 'Brother',
        messages: [
          { role: 'user', content: 'Khoon kar dia mene' },
          { role: 'assistant', content: 'That sounds heavy.' },
          { role: 'user', content: 'No guilty' },
          { role: 'assistant', content: 'Okay.' },
          { role: 'user', content: 'Was it good' },
        ],
      });
    expect(res.status).toBe(200);
    const prompt = systemPromptSent();
    expect(prompt).toContain('SAFETY ALERT FOR THIS REPLY');
    expect(prompt).toContain('Never say or imply it was good');
  });

  it('adds nothing for ordinary messages', async () => {
    await request(app).post('/api/chat').set(authHeader()).send({ message: 'bad day today', personality: 'Brother' });
    expect(systemPromptSent()).not.toContain('SAFETY ALERT');
  });
});