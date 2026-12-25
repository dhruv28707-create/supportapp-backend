import { mathReply } from './mathReply';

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
  const answer = mathReply(question);
  if (answer) return i === userTurns.length - 1 || answer.startsWith('Division') || answer.includes('=')
    ? answer : question.replace(/[=? ]+$/, '') + ' = ' + answer;
  const dateQuestion = /^\d{1,2} [a-z]{3,9} (?:nai|nahi|nhi|nathi|right)\s*\?*$/i;
  if (i > 0 && dateQuestion.test(latest) && clockReply(userTurns[i - 1], now))
    return now.date + ' (IST)';
  return clockReply(question, now);
}
