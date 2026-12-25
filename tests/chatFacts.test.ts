import { expect, it } from 'vitest';
import { factualReply, indiaNow } from '../src/services/chatFacts';

const now = indiaNow(new Date('2026-12-24T19:29:00Z'));

it('uses the Indian calendar and clock around midnight', () => {
  expect(indiaNow(new Date('2026-12-24T18:29:59Z')).date).toBe('Thursday, 24 December 2026');
  expect(indiaNow(new Date('2026-12-24T18:30:00Z')).date).toBe('Friday, 25 December 2026');
  expect(factualReply(['Aj konsa din hai'], now)).toBe('Aaj Friday, 25 December 2026 hai. 😊');
  expect(factualReply(['Aj konsa din hai', '25 December nai ?'], now)).toBe('Friday, 25 December 2026 (IST)');
  expect(factualReply(['Aaje kayo divas chhe?'], now)).toContain('Friday, 25 December 2026');
  expect(factualReply(['Abhi kitne baje hain?'], now)).toBe('Abhi 12:59 AM IST hai.');
  expect(factualReply(['What time is it?'], now)).toBe('12:59 AM IST');
});

it.each([
  ['987654 x 123456', '121,931,812,224'],
  ['9007199254740992 + 1', '9,007,199,254,740,993'],
  ['0.1 + 0.2', '0.3'], ['-3 + 4 * 5', '17'], ['(8 - 2) ÷ 4', '1.5'],
  ['1/3 * 3', '1'], ['1/3', '1/3'], ['4/(1-1)', 'Division by zero is undefined.'],
])('calculates %s', (input, expected) => {
  expect(factualReply([input], now)).toBe(expected);
});

it.each(['25/12/2026', '2026-12-25', '2+3 is stressing me out', '2+3)', '1+2;foo()', '2**5', '1+'.repeat(120) + '1'])(
  'leaves ambiguous or unsupported input to chat: %s', input => {
    expect(factualReply([input], now)).toBeUndefined();
  }
);
