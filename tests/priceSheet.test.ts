import { it, expect } from 'vitest';
import { calculateQuote, getPricingMatrix } from '../src/config/pricing';
it('new price table matches the price sheet', () => {
  const m = getPricingMatrix();
  const sheet: Record<string, number[]> = {
    Father: [49, 59, 499, 599], Mother: [39, 49, 399, 499], Brother: [39, 49, 399, 499],
    Sister: [35, 45, 419, 529], 'Best Friend': [29, 37, 349, 444], Mentor: [19, 33, 227, 393],
    Guide: [51, 63, 611, 749], Stranger: [69, 81, 823, 971],
  };
  for (const [p, [mp, mu, yp, yu]] of Object.entries(sheet)) {
    const e = (m as unknown as Record<string, { pro: Record<string, number>; ultimate: Record<string, number> }>)[p];
    expect([e.pro.monthly, e.ultimate.monthly, e.pro.yearly, e.ultimate.yearly]).toEqual([mp, mu, yp, yu].map((n) => n * 100));
  }
  expect(calculateQuote(['Father', 'Mentor', 'Stranger'], 'pro', 'monthly').total).toBe(49 + 19 + 69);
  expect(calculateQuote(Object.keys(sheet), 'ultimate', 'yearly').total).toBe(599+499+499+529+444+393+749+971);
});