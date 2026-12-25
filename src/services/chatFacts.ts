const zone = 'Asia/Kolkata';
const calendar = new Intl.DateTimeFormat('en-GB', {
  timeZone: zone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
});
const clock = new Intl.DateTimeFormat('en-US', {
  timeZone: zone, hour: 'numeric', minute: '2-digit', hour12: true,
});

export function indiaNow(now: Date) {
  return { date: calendar.format(now), time: clock.format(now) + ' IST' };
}

// Keep decimal inputs as exact fractions, including intermediate divisions.
type Fraction = [bigint, bigint];
function formatResult([n, d]: Fraction): string {
  if (!d) return 'Division by zero is undefined.';
  if (d < 0n) return formatResult([-n, -d]);
  const sign = n < 0n ? '-' : '';
  const magnitude = n < 0n ? -n : n;
  let result = sign + (magnitude / d).toLocaleString('en-US');
  let remainder = magnitude % d;
  if (remainder) result += '.';
  for (let i = 0; remainder && i < 12; i++) {
    remainder *= 10n;
    result += String(remainder / d);
    remainder %= d;
  }
  return remainder ? n.toString() + '/' + d.toString() : result;
}

function calculate(input: string): string | undefined {
  if (input.length > 200) return;
  const source = input.toLowerCase().replace(/^(?:calculate|solve|what is|what's)\s+/, '')
    .replace(/\s*(?:kitna (?:hai|hoga)|ketla thay|[=?]+)$/, '')
    .replace(/[x×]/g, '*').replace(/÷/g, '/').replace(/−/g, '-').trim();
  // Don't interpret calendar dates, phone numbers or prose as arithmetic.
  if (/^\d{1,4}([/-])\d{1,2}\1\d{1,4}$/.test(source) || /^\+\d{7,}$/.test(source)) return;
  const tokens = source.match(/\d+(?:\.\d+)?|\.\d+|[^\s]/g) ?? [];
  let pos = 0;
  let operations = 0;
  function factor(): Fraction {
    const token = tokens[pos++];
    if (token === '(') {
      const value = sum();
      if (tokens[pos++] !== ')') throw new SyntaxError();
      return value;
    }
    if (token === '-' || token === '+') {
      const [n, d] = factor();
      return [token === '-' ? -n : n, d];
    }
    if (!token || !/^[\d.]+$/.test(token) || token === '.') throw new SyntaxError();
    return [BigInt(token.replace('.', '')), 10n ** BigInt(token.split('.')[1]?.length ?? 0)];
  }
  function product(): Fraction {
    let [n, d] = factor();
    while (tokens[pos] === '*' || tokens[pos] === '/') {
      const multiply = tokens[pos++] === '*';
      const [a, b] = factor();
      operations++;
      if (!b || (!multiply && !a)) d = 0n;
      n *= multiply ? a : b;
      d *= multiply ? b : a;
    }
    return [n, d];
  }
  function sum(): Fraction {
    let [n, d] = product();
    while (tokens[pos] === '+' || tokens[pos] === '-') {
      const add = tokens[pos++] === '+';
      const [a, b] = product();
      operations++;
      n = n * b + (add ? a : -a) * d;
      d *= b;
    }
    return [n, d];
  }
  try {
    const result = sum();
    if (operations && pos === tokens.length) return formatResult(result);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

function clockReply(input: string, now: ReturnType<typeof indiaNow>) {
  const q = input.toLowerCase().replace(/[?!.]+$/, '').trim().replace(/\s+/g, ' ');
  if (/^(?:aaj|aj) (?:k[oa]u?n ?sa (?:din|day)|(?:kya|kaunsi) (?:date|tarikh|tareekh)|(?:date|tarikh|tareekh) kya) (?:hai|he|h)$/.test(q))
    return 'Aaj ' + now.date + ' hai. 😊';
  if (/^(?:aaje|aje) (?:kayo (?:divas|var|vaar|day)|ketli (?:tarikh|date)|(?:tarikh|date) shu) (?:che|chhe)$/.test(q))
    return 'Aaje ' + now.date + ' chhe. 😊';
  if (/^(?:abhi )?(?:time kya|kya time|kitne baje|kitna time hua) (?:hai|hain|he|h)$/.test(q))
    return 'Abhi ' + now.time + ' hai.';
  if (/^(?:atyare )?(?:ketla vagya|ketlo time thayo|time shu) (?:che|chhe)$/.test(q))
    return 'Atyare ' + now.time + ' chhe.';
  if (/^(?:what day is (?:it|today|it today)|what(?: is|'s) (?:today's date|the date(?: today)?)|today'?s date|date today)$/.test(q))
    return now.date + ' (IST)';
  if (/^(?:what time is it(?: now| in india)?|what(?: is|'s) the (?:current )?time|current time|time now)$/.test(q))
    return now.time;
  if (/^(?:current |today'?s )?date (?:and|&) time$/.test(q)) return now.date + ', ' + now.time;
}

export function factualReply(userTurns: string[], now: ReturnType<typeof indiaNow>) {
  const latest = userTurns[userTurns.length - 1];
  const challenge = /^(?:(?:ye|yeh) )?(?:galat|galat jawab hai|wrong|that's wrong|check again|phir se check karo|khotu chhe)[?!. ]*$/i;
  let i = userTurns.length - 1;
  while (i > 0 && challenge.test(userTurns[i])) i--;
  const question = userTurns[i];
  const answer = calculate(question);
  if (answer) return i === userTurns.length - 1 || answer.startsWith('Division')
    ? answer : question.replace(/[=? ]+$/, '') + ' = ' + answer;
  const dateQuestion = /^\d{1,2} [a-z]{3,9} (?:nai|nahi|nhi|nathi|right)\s*\?*$/i;
  if (i > 0 && dateQuestion.test(latest) && clockReply(userTurns[i - 1], now))
    return now.date + ' (IST)';
  return clockReply(question, now);
}
