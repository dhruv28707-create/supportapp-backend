// Keep decimal inputs as exact fractions, including intermediate divisions.
type Fraction = [bigint, bigint];
function gcd(a: bigint, b: bigint): bigint {
  while (b) [a, b] = [b, a % b];
  return a < 0n ? -a : a;
}

function exactRoot(n: bigint): bigint | undefined {
  if (n < 0n) return;
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) {
    const next = (x + n / x) / 2n;
    if (next >= x) return x * x === n ? x : undefined;
    x = next;
  }
}

// Cap intermediate results as well as input length, especially for nested powers.
function bounded(n: bigint, d: bigint): Fraction {
  if (n.toString(2).length > 1024 || d.toString(2).length > 1024) throw new SyntaxError();
  return [n, d];
}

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
  if (!remainder) return result;
  const divisor = gcd(n, d);
  return String(n / divisor) + '/' + String(d / divisor);
}

function calculate(input: string): string | undefined {
  if (input.length > 200) return;
  const source = input.toLowerCase().replace(/^(?:calculate|solve|what is|what's)\s+/, '')
    .replace(/\s*(?:kitna (?:hai|hoga)|ketla thay|[=?]+)$/, '')
    .replace(/sqrt|square root of/g, '√').replace(/²/g, '^2').replace(/³/g, '^3')
    .replace(/[x×]/g, '*').replace(/÷/g, '/').replace(/−/g, '-').trim();
  // Don't interpret calendar dates, phone numbers or prose as arithmetic.
  if (/^\d{1,4}([/-])\d{1,2}\1\d{1,4}$/.test(source) || /^\+\d{7,}$/.test(source)) return;
  const tokens = source.match(/\d+(?:\.\d+)?|\.\d+|[^\s]/g) ?? [];
  let pos = 0;
  let operations = 0;
  function atom(): Fraction {
    const token = tokens[pos++];
    if (token === '(') {
      const value = sum();
      if (tokens[pos++] !== ')') throw new SyntaxError();
      return value;
    }
    if (token === '√') {
      const [n, d] = atom();
      if (!d) return [1n, 0n];
      const divisor = gcd(n, d) * (d < 0n ? -1n : 1n);
      const a = exactRoot(n / divisor);
      const b = exactRoot(d / divisor);
      if (a === undefined || b === undefined) throw new SyntaxError();
      operations++;
      return [a, b];
    }
    if (!token || !/^[\d.]+$/.test(token) || token === '.') throw new SyntaxError();
    return [BigInt(token.replace('.', '')), 10n ** BigInt(token.split('.')[1]?.length ?? 0)];
  }
  function factor(): Fraction {
    if (tokens[pos] === '-' || tokens[pos] === '+') {
      const sign = tokens[pos++];
      const [n, d] = factor();
      return [sign === '-' ? -n : n, d];
    }
    let [n, d] = atom();
    if (tokens[pos] === '!') {
      pos++;
      if (!d || n % d || n / d < 0n || n / d > 100n) throw new SyntaxError();
      let value = 1n;
      for (let i = 2n; i <= n / d; i++) value *= i;
      [n, d] = [value, 1n];
      operations++;
    }
    if (tokens[pos] !== '^') return [n, d];
    pos++;
    const [a, b] = factor();
    if (!d || !b) return [1n, 0n];
    if (a % b || (!n && !a)) throw new SyntaxError();
    const power = a / b;
    const k = power < 0n ? -power : power;
    if (k > 512n || BigInt(Math.max(n.toString(2).length, d.toString(2).length)) * k > 2048n)
      throw new SyntaxError();
    operations++;
    return power < 0n ? bounded(d ** k, n ** k) : bounded(n ** k, d ** k);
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
      bounded(n, d);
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
      bounded(n, d);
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


// Collect integer polynomial terms on both sides, then solve ax² + bx + c = 0.
function equation(q: string): string | undefined {
  const sides = q.replace(/^solve(?: for x)? /, '').replace(/²/g, '^2').replace(/−/g, '-')
    .replace(/\s*([+*^=-])\s*/g, '$1').split('=');
  if (sides.length !== 2 || !q.includes('x')) return;
  const coefficients = [0n, 0n, 0n];
  for (const [index, side] of sides.entries()) {
    const terms = side.match(/[+-]?[^+-]+/g);
    if (terms?.join('') !== side) return;
    for (const term of terms) {
      const match = /^([+-]?)(?:(\d+)\*?)?x(\^2)?$/.exec(term);
      if (!match && !/^[+-]?\d+$/.test(term)) return;
      const degree = match ? (match[3] ? 2 : 1) : 0;
      const value = match ? BigInt(match[1] + (match[2] || '1')) : BigInt(term);
      coefficients[degree] += index ? -value : value;
    }
  }
  const [c, b, a] = coefficients;
  if (!a) {
    if (!b) return c ? 'No solution.' : 'All real values of x satisfy the equation.';
    return 'x = ' + formatResult([-c, b]);
  }
  const delta = b * b - 4n * a * c;
  if (delta < 0n) return 'No real roots.';
  const root = exactRoot(delta);
  if (root === undefined) return 'x = (' + String(-b) + ' ± √' + String(delta) + ') / (' + String(2n * a) + ')';
  const first = formatResult([-b + root, 2n * a]);
  return 'x = ' + first + (root ? ' or x = ' + formatResult([-b - root, 2n * a]) : '');
}

// Only complete questions with explicit quantities and units qualify for a direct answer.
function wordProblem(q: string): string | undefined {
  const work = /^(\w+) can (?:do|finish|complete) (?:a|the) (?:job|work|task) in (\d+) (days?|hours?)[,.]? (?:and )?(\w+) can (?:do|finish|complete) (?:it|the same (?:job|work|task)) in (\d+) (days?|hours?)[.,]? how long (?:will (?:it|they) take|would it take)(?: them)?(?: working)? together$/.exec(q);
  if (work) {
    const [, first, a, unit, second, b, otherUnit] = work;
    if (first === second || !Number(a) || !Number(b) || !unit.startsWith(otherUnit[0])) return;
    const duration = calculate('1/(1/' + a + '+1/' + b + ')');
    if (duration) return '1 ÷ (1/' + a + ' + 1/' + b + ') = ' + duration + ' ' +
      unit.replace(/s$/, '') + (duration === '1' ? '' : 's');
  }
  const percent = /^(?:(?:what is|calculate|find) )?(\d+(?:\.\d+)?)% of (₹?)(\d+(?:\.\d+)?)$/.exec(q);
  const local = /^(₹?)(\d+(?:\.\d+)?) (?:ka|nu) (\d+(?:\.\d+)?)%(?: kitna (?:hai|hoga)| ketla thay)?$/.exec(q);
  if (percent || local) {
    const [rate, currency, amount] = local ? [local[3], local[1], local[2]] : percent!.slice(1);
    const answer = calculate(amount + '*' + rate + '/100');
    if (answer) return currency + answer;
  }

  const price = /^(?:(?:a|an|the) \w+ (?:costs|is priced at) |(?:price|marked price) is )?(₹?)(\d+(?:\.\d+)?)\.? (?:with |after |par |pe |a )?(\d+(?:\.\d+)?)% (?:discount|off)(?:,? (?:and|then|followed by|aur) (\d+(?:\.\d+)?)% (gst|tax|discount|off))?[.,]? (?:(?:what is |what's |find |calculate )?(?:the )?(?:final price|final amount|selling price|total cost)|kitna (?:hoga|dena padega)|ketla thase)$/.exec(q);
  if (price) {
    const [, currency, amount, discount, second, kind] = price;
    const tax = kind === 'gst' || kind === 'tax';
    if (Number(discount) > 100 || (!tax && second && Number(second) > 100)) return;
    const discounted = amount + '*(100-' + discount + ')/100';
    const subtotal = calculate(discounted);
    if (!subtotal) return;
    if (!second) return currency + subtotal;
    const total = calculate(discounted + '*(100' + (tax ? '+' : '-') + second + ')/100');
    if (total) return currency + subtotal + ' ' + (tax ? '+' : '−') + ' ' + second + '% ' +
      (kind === 'gst' ? 'GST' : kind) + ' = ' + currency + total;
  }

  const trip = /^(?:(?:a|the) (?:train|car|bus|bike)|i) (?:travels?|covers?|drives?) (\d+(?:\.\d+)?) km in (\d+(?:\.\d+)?) (hours?|minutes?)(?: and (?:then )?(?:another )?(\d+(?:\.\d+)?) km in (\d+(?:\.\d+)?) (hours?|minutes?))?[.,]? (?:what is|what's|find|calculate) (?:the |its |my )?average speed(?: in km\/h)?$/.exec(q);
  if (trip) {
    const [, distance, time, unit, more = '0', extra = '0', extraUnit = 'hours'] = trip;
    if (!Number(time) || (trip[4] && !Number(extra))) return;
    const hours = time + (unit.startsWith('minute') ? '/60' : '') +
      '+' + extra + (extraUnit.startsWith('minute') ? '/60' : '');
    const speed = calculate('(' + distance + '+' + more + ')/(' + hours + ')');
    if (speed) return 'Total distance ÷ total time = ' + speed + ' km/h';
  }

  const ratio = /^(?:split|divide|share) (₹?)(\d+(?:\.\d+)?) (?:in|into) (?:the |a )?ratio (\d+(?:\s*:\s*\d+){1,4})$/.exec(q);
  if (ratio) {
    const [, currency, amount, parts] = ratio;
    const weights = parts.split(/\s*:\s*/);
    if (weights.some(w => !Number(w))) return;
    const shares = weights.map(w => calculate(amount + '*' + w + '/(' + weights.join('+') + ')'));
    if (shares.every(Boolean)) return shares.map(value => currency + value).join(' : ');
  }
}

export function mathReply(input: string): string | undefined {
  if (input.length > 400 || !/\d/.test(input)) return;
  const q = input.toLowerCase().replace(/\s+/g, ' ').replace(/[?]+$/, '').trim()
    .replace(/\b\d+(?:,\d+)+\b/g, number =>
      /^(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})$/.test(number) ? number.replace(/,/g, '') : number);
  if (q.includes('=') && q.includes('x')) {
    const solution = equation(q);
    if (solution) return solution;
  }
  if (q.includes('%') || q.includes('average speed') || q.includes('ratio') || q.endsWith('together'))
    return wordProblem(q);
  if (q.length > 200 || /x\s*[+-]/.test(q) || /[a-z]{2}/.test(q.replace(/^(?:calculate|solve|what is|what's) /, '')
    .replace(/(?:kitna (?:hai|hoga)|ketla thay)$/, '').replace(/sqrt|square root of/g, ''))) return;
  return calculate(q);
}
