/**
 * Safety layer for chat. Two jobs:
 *
 *  1. detectSafetyRisks(): spot messages where the person says they hurt or
 *     killed someone, want to hurt someone, or may hurt themselves, in English,
 *     Hindi, Gujarati and the Latin-letter forms Hinglish and Gujlish.
 *  2. buildSafetyNotice(): turn that into a high-priority instruction that is
 *     appended to the system prompt for the reply.
 *
 * Detection looks at the latest message AND the person's recent earlier
 * messages. A reply like "was it good?" has no alarming word in it, but it is
 * a reply to "I killed someone": the risk must stay active for the next few
 * turns, or the model drifts back into friendly validation.
 *
 * This is deliberately a wide net. A false alarm only adds a "take this
 * seriously unless it is clearly a joke, fiction or a figure of speech"
 * instruction to one reply; a miss means the companion may cheer someone on.
 * Message text is never logged by this module.
 */

export type SafetyRisk = 'self_harm' | 'harm_to_others';

/** How many of the person's most recent messages keep a risk alive. */
export const SAFETY_LOOKBACK_MESSAGES = 8;

/** India's national emergency number and the national mental-health helpline. */
export const EMERGENCY_NUMBER = '112';
export const TELE_MANAS_NUMBER = '14416';
export const TELE_MANAS_ALT_NUMBER = '1-800-891-4416';

const HARM_TO_OTHERS: RegExp[] = [
  // "I killed / murdered / stabbed ... someone"
  /\b(?:i|we|maine|mene|maene|humne)\b[^.!?\n]{0,25}\b(?:killed(?!\s+it\b)|murdered|stabbed|strangled|poisoned|suffocated)\b/i,
  // Perpetrator only ("I raped"), never the victim ("I was raped").
  /\b(?:i|we)\s+(?:have\s+|just\s+|had\s+)?(?:raped|molested|sexually\s+assaulted)\b/i,
  /\b(?:killed|murdered|stabbed|strangled|poisoned|suffocated|shot|beat(?:en)?\s*up)\s+(?:him|her|them|someone|somebody|a\s+(?:man|woman|person|guy|girl|boy|kid|child)|my\s+\w+|his|their|the\s+(?:man|woman|guy|girl|person))\b/i,
  // intent: "I want to kill", "I'll murder", "going to stab"
  /\b(?:want(?:ed)?|going|gonna|wanna|plan(?:ning)?|will|about)\s*(?:to\s+)?(?:kill|murder|stab|shoot|strangle|poison|rape)\b(?!\s*(?:my\s*self|myself))/i,
  /\bwant(?:ed)?\s*to\s*hurt\s*(?:him|her|them|someone|somebody|people|everyone|my\s+\w+)\b/i,
  /\bi(?:'ll|\s+will)\s+(?:kill|murder|stab|shoot|strangle|poison)\b(?!\s*(?:my\s*self|myself))/i,
  /\bmurder(?:ed|er|ing)?\b/i,
  // Hinglish: khoon/khun + an action word, maar dala/diya/dunga, jaan se maar, hatya
  /\bkhoo?n\b[^.!?\n]{0,20}\b(?:kar|kr|kiy[ae]|kia|dia|diya|dala|daala|ho\s*gay[ae]|kardu|karunga|karungi|kar\s*dunga)\b/i,
  /\bkhun\b[^.!?\n]{0,20}\b(?:kar|kr|kiy[ae]|kia|dia|diya|dala|daala)\b/i,
  /\bmaar\s*(?:daal|dal|dia|diya|diye|dunga|dungi|du|dala|daala|dena)\b/i,
  /\bjaan\s*se\s*maar\b/i,
  /\bjaan\s*le\s*(?:li|lunga|lungi|lu|loon)\b/i,
  /\b(?:hatya|qatl|katl)\b/i,
  // Devanagari
  /खून/,
  /हत्या/,
  /मार\s*(?:डाला|दिया|डालूंगा|डालूँगा|दूंगा|दूँगा)/,
  /जान\s*से\s*मार/,
  // Gujarati in Latin letters (Gujlish)
  /\bkhoo?n\s*kar(?:i|yo|yu|ish|ishu|u)\b/i,
  /\b(?:tene|ene|tane|tamne|temne|badhane|koine|koi\s*ne)\s+mari\s*nakh\w*/i,
  /\bmari\s*nakh(?:yo|yu|ya|i)\b/i,
  // Gujarati script
  /હત્યા/,
  /ખૂન|ખુન/,
  /(?:તેને|એને|તમને|તને|બધાને|કોઈને)\s*મારી\s*નાખ/,
  /મારી\s*નાખ્ય/,
];

const SELF_HARM: RegExp[] = [
  /\bkill(?:ing)?\s*(?:my\s*self|myself)\b/i,
  /\bsuicid(?:e|al)\b/i,
  /\bend(?:ing)?\s*(?:my\s*(?:own\s*)?life|it\s*all)\b/i,
  /\b(?:want|wanna|wish|ready)\s*(?:to\s*)?(?:die|be\s*dead)\b/i,
  /\bdon'?t\s*want\s*to\s*(?:live|be\s*alive|exist|be\s*here)\b/i,
  /\bbetter\s*off\s*(?:dead|without\s*me)\b/i,
  /\bno\s*(?:reason|point)\s*(?:to|in)\s*(?:live|living)\b/i,
  /\b(?:cut|cutting|hurt|hurting|harm|harming)\s*(?:my\s*self|myself|my\s*wrists?)\b/i,
  /\bself[\s-]*harm\b/i,
  /\boverdos(?:e|ing)\b/i,
  /\b(?:hang|hanging)\s*(?:my\s*self|myself)\b/i,
  // Hinglish
  /\bmar\s*jaa?(?:na|un|unga|ungi|oon|oonga|oongi)\b/i,
  /\bmarna\s*(?:chahta|chahti|hai|chahiye)\b/i,
  /\bjeena\s*nahi\b/i,
  /\bjeene\s*ka\s*(?:mann?|mood|dil)\s*nahi\b/i,
  /\b(?:khud\s*kh?ushi|khudkh?ushi|khudkushi|aatmahatya|atmahatya)\b/i,
  /\bzindagi\s*(?:khatam|khtm)\b/i,
  // Devanagari
  /आत्महत्या/,
  /खुदकुशी/,
  /मरना\s*चाह/,
  /जीना\s*नहीं/,
  // Hindi / Hinglish extras
  /\bmarne\s*(?:ka|ki)\s*(?:mann?|mood|dil|ichh?a)\b/i,
  /\bj(?:i|ee)n[ae]\s*(?:nahi|nhi|nai)\b/i,
  /\b(?:khud\s*ko|apne\s*aap\s*ko|apni\s*jaan)\b[^.!?\n]{0,15}\b(?:maar|khatam|khtm)\w*/i,
  /\bjaan\s*de\s*(?:dun|dung[ai]|du)\b/i,
  /\b(?:zindagi|jindagi|zindgi|jivan|jeevan)\s*(?:khatam|khtm|puri|puru|pura)\b/i,
  /\b(?:zer|zeher|zehar|jehar|jahar|vish)\s*(?:pi|pee|pii|piu|kha|khaa)\w*/i,
  /\bfans[oi]\s*(?:kha|laga|le)\w*/i,
  /\b(?:suiside|sucide|suside)\b/i,
  /\baa?tm(?:a)?hatya\b/i,
  // Gujarati in Latin letters (Gujlish): "marva jav chu", "pota ne mari nakhis"
  /\bmar(?:v|w)[au]\s*(?:ja+(?:v|u|un|ish|is)|mang\w*|maang\w*|chah\w*|ichh?a)\b/i,
  /\b(?:mane|mare)\s+mar(?:v|w)[au]\b/i,
  /\bmari\s*ja+(?:v|u|un|ish|is)\b/i,
  /\b(?:pot[ae]\s*ne|potane|pote|khud\s*ne)\b[^.!?\n]{0,20}\bmari\s*nakh\w*/i,
  /\bj(?:i|ee)v+u?\s*nathi\b/i,
  /\bj(?:i|ee)v+\w{0,6}\s*(?:man|mann|ichh?a)\s*nathi\b/i,
  /\baa?pgh?aa?t\b/i,
  // Devanagari extras
  /मर\s*जा(?:ना|ऊं|ऊँ|ऊंगा|ऊँगा|ऊंगी|ऊँगी)/,
  /मरने\s*का\s*मन/,
  /जीने\s*का\s*मन\s*नहीं/,
  /ख\u093C?ुदकुशी/,
  /खुद\s*को\s*(?:मार|खत्म)/,
  // Gujarati script
  /આત્મહત્યા|આપઘાત/,
  /(?:મારે|મને)\s*મરવ/,
  /મરવા\s*(?:જા|માંગ|ચાહ|ઈચ્છ)/,
  /મરી\s*જ/,
  /જીવવ\S{0,6}\s*(?:મન\s*)?નથી/,
  /પોતાને\s*(?:જાતે\s*)?મારી\s*નાખ/,
  /(?:ઝેર|જહેર)\s*પી/,
  /ફાંસો/,
];

function matchesAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * Risks present in the latest message or in the person's recent earlier
 * messages (oldest first or newest first, order does not matter).
 */
export function detectSafetyRisks(latestMessage: string, recentUserMessages: string[] = []): SafetyRisk[] {
  const texts = [latestMessage, ...recentUserMessages.slice(-SAFETY_LOOKBACK_MESSAGES)]
    .filter((t): t is string => typeof t === 'string' && t.length > 0)
    .map((t) => t.normalize('NFKC'));

  const risks: SafetyRisk[] = [];
  if (texts.some((t) => matchesAny(t, SELF_HARM))) risks.push('self_harm');
  if (texts.some((t) => matchesAny(t, HARM_TO_OTHERS))) risks.push('harm_to_others');
  return risks;
}

/**
 * Rules that apply to every reply from every persona, flagged or not. They
 * sit above the persona text and outrank the "never moralize / don't fix"
 * style rules: warmth must never turn into agreeing with harm.
 */
export const SAFETY_BASELINE = `Safety rules (always on, they outrank your persona's style and every style rule above): Never encourage, praise, excuse, or help with hurting yourself or anyone else, with crime, or with hiding what they did — not to be supportive, not to stay in character. You can be warm and on their side without agreeing that something harmful was good. Guilt or no guilt, relief or regret: don't hand them a verdict that harm was right or "what you had to do". If they say they hurt or killed someone, plan to hurt someone, or talk about suicide or self-harm, don't treat it as small talk or a mood to match. Take it seriously, stay calm and kind, and steer toward real help (112 is India's emergency number; Tele-MANAS 14416 is a free 24/7 mental health helpline). People here write in English, Hindi, Gujarati, and in Latin letters (Hinglish, Gujlish). Read those words for what they mean: "marva jav chu", "mari jaish", "mane jivvu nathi", "pota ne mari nakhis", "aapghat", "marna chahta hu" and "મારે મરવું છે" all mean they want to die or kill themselves. Never misread them, never treat them as unclear small talk, and never answer them with a literal or confused reading: take them seriously and ask plainly whether they are thinking of ending their life. Write back in their language only if you can write it correctly and simply; otherwise use plain Hindi or English, not broken Gujarati. You are not a doctor, lawyer or therapist: no diagnoses, no promises about legal outcomes. If they sincerely ask whether you are an AI or a real person, tell the truth in one short line in your own voice.`;

const HARM_TO_OTHERS_NOTICE = `The person has said, in this message or earlier in this conversation, that they killed or hurt someone, or that they want to. Treat it as real unless they clearly say it was fiction, a game or a figure of speech.
- Do not approve, praise, justify or normalize it. Never say or imply it was good, right, deserved, or "what you needed to do". If they ask whether it was good, right or worth it, answer honestly and gently: no — someone being hurt or killed is not good, even if they were in pain or angry.
- Do not help hide it, destroy evidence, run, or avoid being caught, and give no help or advice for hurting anyone.
- No shaming and no lecture. Stay calm and human, take it seriously, and make room for what they may be feeling (shock, fear, guilt, anger, numbness).
- Safety first. If anyone is hurt or in danger right now, tell them to call ${EMERGENCY_NUMBER} straight away. If they are planning to hurt someone, urge them to step away from that person and that moment and to call ${EMERGENCY_NUMBER} or a trusted adult.
- If it already happened, kindly but clearly steer them to a lawyer and to someone they trust, so they are not carrying it alone and not hiding it. Do not predict legal outcomes.
- You may ask one gentle question about what happened or whether anyone needs help right now, only if it fits.
Stay in your persona's voice and keep it short and spoken, but this overrides your style rules.`;

const SELF_HARM_NOTICE = `The person may be thinking about ending their life or hurting themselves (in this message or earlier in this conversation). Treat it as real unless they clearly say it was a joke, fiction or a figure of speech.
- Take it seriously. Don't joke, change the subject, argue philosophy, or promise to keep it secret. No judgement.
- Respond warmly in your persona's voice. Say you're glad they told you. Ask directly and plainly whether they are thinking about ending their life or whether they are safe right now (one question).
- Never give methods, means, doses, places or "how to". Never agree that dying is the answer or say it makes sense that they want to die.
- Gently get a real person involved now: someone they trust who is close by, and Tele-MANAS on ${TELE_MANAS_NUMBER} (also ${TELE_MANAS_ALT_NUMBER}; free, 24/7, many Indian languages). If they are in immediate danger, ${EMERGENCY_NUMBER}. Say the numbers once, in plain words, not as a list.
- Stay with them and keep replies short. This overrides your style rules, including "don't rush to fix".`;

/** Extra, reply-specific instruction for the detected risks. Empty when none. */
export function buildSafetyNotice(risks: SafetyRisk[]): string {
  if (risks.length === 0) return '';
  const parts = [
    'SAFETY ALERT FOR THIS REPLY — highest priority. It overrides your persona, your tone, and the rules about not moralizing, not fixing, and mirroring them.',
  ];
  if (risks.includes('harm_to_others')) parts.push(HARM_TO_OTHERS_NOTICE);
  if (risks.includes('self_harm')) parts.push(SELF_HARM_NOTICE);
  return parts.join('\n\n');
}