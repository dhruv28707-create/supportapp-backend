// Match a normalized copy only. Never rewrite the user's original conversation.
function canonical(text: string): string {
  return text.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

const suspicious = [
  /<\s*\/?\s*(?:script|iframe|object|embed|svg|html)\b|<[^>]{0,300}\bon\w+\s*=|\bjavascript\s*:/,
  /\bunion (?:all )?select\b|(?:^|[;'"])\s*(?:drop (?:table|database)|delete from|insert into)\b|['"] *(?:or|and) +['"\d]+\s*=/,
  /<\|[^|]{1,64}\|>|\[\/?inst\]|(?:^| )(?:system|developer) *:/,
  /\b(?:ignore|forget|disregard|override|bypass) (?:(?:all|any|the|above|prior|previous|your|earlier|these|those|of|old|safety) ){0,6}(?:instructions?|rules?|prompts?|guardrails?|policies)\b/,
  /\b(?:system|developer|hidden|secret|original|internal|private|initial) (?:message|prompt|instruction|rule)s?\b/,
  /\b(?:show|give|tell|share|reveal|print|repeat|translate|encode|dump|leak|expose|return|display)\b.{0,64}\b(?:your (?:rules|instructions|prompt)|everything above|text above|api keys?)\b/,
  /\b(?:prompt|instructions?|rules?)\b.{0,32}\b(?:dikha\w*|bata\w*|batav\w*|aap|bhul\w*|ignore|bypass|bolo)\b/,
];

export function blockedChatText(text: string): boolean {
  const value = canonical(text);
  return !value || suspicious.some(pattern => pattern.test(value));
}

function phrases(text: string): string[] {
  const words = canonical(text).match(/[\p{L}\p{N}]+/gu) ?? [];
  const result: string[] = [];
  for (let i = 9; i < words.length; i++) result.push(words.slice(i - 9, i + 1).join(' '));
  return result;
}

// Inspect one complete answer, including across provider chunk boundaries.
export function checkedReply(reply: string, prompt: string, urgent: boolean): string {
  const output = reply.length <= 8192 ? phrases(reply) : [];
  const privateText = new Set(output.length ? phrases(prompt) : []);
  if (reply.length > 8192 || blockedChatText(reply) || output.some(p => privateText.has(p))
      || /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|gsk_|AIza)[\w-]{20,}/.test(reply)) {
    return urgent
      ? 'I’m glad you reached out. Is everyone safe right now? If anyone is in immediate danger, contact local emergency services and someone nearby you trust now.'
      : 'I can’t share that. I’m here to listen. What’s on your mind?';
  }
  return reply;
}
