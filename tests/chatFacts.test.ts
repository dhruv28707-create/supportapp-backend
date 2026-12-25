import { expect, it } from 'vitest';
import { factualReply, indiaNow } from '../src/services/chatFacts';
import { buildSystemPrompt } from '../src/services/promptService';

it('limits math instructions to relevant questions and preserves the safety override', () => {
  const question = 'Calculate the speed of a train that travels 120 km.';
  expect(buildSystemPrompt('Brother', undefined, [], question)).toContain('Ask for missing information');
  for (const text of ['I feel alone', 'I got 35% and I feel ashamed', 'I failed 3 times. How many more tries?']) {
    expect(buildSystemPrompt('Brother', undefined, [], text)).not.toContain('Only for a math question');
  }
  expect(buildSystemPrompt('Brother', undefined, ['self_harm'], question)).not.toContain('Only for a math question');
});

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

it.each([
  ['2^3^2', '512'], ['-2^2', '-4'], ['(-2)^2', '4'], ['2^-3', '0.125'],
  ['sqrt(144) + 5!', '132'], ['√(9/16)', '0.75'], ['10! / (3! * 7!)', '120'],
  ['2/6', '1/3'], ['solve 3x + 7 = 2x - 1', 'x = -8'],
  ['solve for x 3x = 1', 'x = 1/3'], ['x² - 5x + 6 = 0', 'x = 3 or x = 2'],
  ['x^2 = 2', 'x = (0 ± √8) / (2)'], ['x^2 + 1 = 0', 'No real roots.'],
  ['x + 1 = x + 2', 'No solution.'],
  ['What is 12.5% of ₹1,20,000?', '₹15,000'],
  ['800 ka 12.5% kitna hai?', '100'], ['800 nu 15% ketla thay?', '120'],
  ['A shirt costs ₹2,000. After 20% discount and 18% GST, what is the final price?', '₹1,600 + 18% GST = ₹1,888'],
  ['₹500 par 20% discount aur 10% discount kitna hoga?', '₹400 − 10% discount = ₹360'],
  ['Divide ₹1200 in the ratio 2:3:5', '₹240 : ₹360 : ₹600'],
  ['A train travels 120 km in 2 hours and another 30 km in 30 minutes. What is its average speed?', 'Total distance ÷ total time = 60 km/h'],
  ['A can finish a job in 6 days and B can finish it in 12 days. How long will they take together?', '1 ÷ (1/6 + 1/12) = 4 days'],
])('checks advanced math: %s', (q, answer) => {
  expect(factualReply([q], now)).toBe(answer);
});

it.each(['2^2^100', '100000!', 'sqrt(-1)', '0^0', '2^0.5', 'x^3 = 4',
  'I got 35% and feel like a failure', '2x + 3 = 9 makes me panic',
  'Mujhe 10th ke maths exam se dar lag raha hai', 'I failed 3 times. How many more tries?',
  'A car travels 120 km. What is its average speed?', 'Price is ₹500 after 20% discount. What was the original price?',
])('does not force a calculator answer for %s', q => {
  expect(factualReply([q], now)).toBeUndefined();
});
