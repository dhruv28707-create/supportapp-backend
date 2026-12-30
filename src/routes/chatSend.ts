import { NextFunction, Response, Request } from 'express';
import { blockedChatText, checkedReply } from '../services/chatGuard';
import {
  PersonalityType,
  PERSONALITIES,
  PERSONALITY_ALIASES,
  RELIGION_ALIASES,
  LimitReachedError,
  AI_TIMEOUT_MS,
  CHAT_MODELS,
  PLAN_CONFIG,
  DEFAULT_PLAN,
  getRequiredPlan,
  getRetiredPersonalityLabel,
  isStrangerPersonality,
  PlanType,
  getQuotaUsageFraction,
} from '../constants';
import { buildSystemPrompt, chatLanguage, RELIGION_KEYS } from '../services/promptService';
import { factualReply, indiaNow } from '../services/chatFacts';
import { ChatTurn, validTurn } from '../services/chatTurn';
import { SAFETY_LOOKBACK_MESSAGES, detectSafetyRisks } from '../services/safetyService';
import {
  consumeMessage,
  getPlanState,
  getNextRefreshAt,
  isPersonaAllowedForState,
  UserMessageState,
} from '../services/messageService';
import { ensureAutoTrial } from '../services/autoTrailService';
import { consumeRateLimit, RateLimitExceededError } from '../services/rateLimitService';
import { db } from '../config/firebaseAdmin';
import { waitUntil } from '@vercel/functions';
import { AuthenticatedRequest } from '../middleware/authMiddleware';
import { extractClientIp } from '../utils/request';
import { logAppEvent, writeAppLog } from '../services/logService';
import { enforceChatIpThrottle } from '../services/chatClientThrottle';

// Abuse backstop on top of the plan quota: a stolen ID token or a scripted
// client cannot hammer the AI providers. Fail-open like the payment limiters.
const CHAT_RATE_LIMIT_MAX = 30;
const CHAT_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

interface ModelTarget {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  // Extra body fields merged into the request (used to suppress any
  // hidden chain-of-thought output on models that support a reasoning mode).
  extraBody?: Record<string, unknown>;
}

// Keep credentials provider-specific. Each model has an independent cooldown.
function getModelTargets(): ModelTarget[] {
  const groq = {
    baseUrl: 'https://api.groq.com/openai/v1/chat/completions',
    apiKey: process.env.GROQ_API_KEY || '',
  };
  const targets = [
    {
      ...groq,
      name: 'groq-qwen',
      model: CHAT_MODELS.primary,
      extraBody: { reasoning_effort: 'none', stop: MODEL_STOP_MARKERS },
    },
    {
      ...groq,
      name: 'groq',
      model: CHAT_MODELS.fallback,
      extraBody: { reasoning_effort: 'low', service_tier: 'on_demand', stop: MODEL_STOP_MARKERS },
    },
    {
      name: 'openrouter-nemotron',
      baseUrl: process.env.PRIMARY_BASE_URL || 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: process.env.PRIMARY_API_KEY || process.env.OPENROUTER_API_KEY || '',
      model: CHAT_MODELS.final,
      extraBody: { reasoning: { enabled: false } },
    },
  ].filter(target => target.apiKey);
  const available = targets.filter(target => !isModelSkipped(target.name));
  return available.length ? available : targets;
}

// Replies are short (1-3 sentences), so 300 tokens caps runaways without
// mid-sentence cuts. Generation time scales with tokens emitted, so this
// stays tight for latency.
const MAX_TOKENS = 300;
const MAX_MESSAGE_LENGTH = 2000;
// Some OpenAI-compatible models occasionally emit one of their internal
// end-of-turn tokens and then continue generating junk. Ask providers to stop
// there, and also filter them locally because a provider can ignore `stop`.
const MODEL_STOP_MARKERS = ['<|endoftext|>', '<|im_end|>', '<|end|>'];
// Bound on the legacy `messages[]` fallback so one request can't force the
// server to scan an unbounded array.
const MAX_LEGACY_MESSAGES = 50;
// Keep enough recent turns for a natural conversation without letting one
// request create an unbounded model context or bill.
const MAX_CONTEXT_MESSAGES = 16;
// History is attacker-authored "conversation" wrapped around a fixed system
// prompt — a full 2000-char budget per history turn (12k chars total) gives
// an injection the width to pre-agree facts, flip the persona, or fake
// policy context in front of the model. History turns therefore get their
// own tight budget: recent user turns are short by design (this is a
// support chat, replies are ~300 tokens), and the live message keeps its
// full MAX_MESSAGE_LENGTH allowance.
const MAX_HISTORY_MESSAGE_CHARS = 500;
const MAX_HISTORY_CHARACTERS = 4000;

interface ChatHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** Remove an accidental model control token and everything after it. */
function removeModelContinuation(text: string): string {
  let stopAt = text.length;
  for (const marker of MODEL_STOP_MARKERS) {
    const index = text.indexOf(marker);
    if (index !== -1 && index < stopAt) stopAt = index;
  }
  return text.slice(0, stopAt);
}

/**
 * A streaming control token can be split over several network chunks. Keep
 * only a possible marker prefix pending so no part of it reaches the client.
 */
function splitSafeStreamText(text: string): { safe: string; pending: string; stopped: boolean } {
  const cleaned = removeModelContinuation(text);
  if (cleaned.length !== text.length) return { safe: cleaned, pending: '', stopped: true };

  let pendingLength = 0;
  for (const marker of MODEL_STOP_MARKERS) {
    const max = Math.min(marker.length - 1, text.length);
    for (let length = max; length > pendingLength; length--) {
      if (marker.startsWith(text.slice(-length))) {
        pendingLength = length;
        break;
      }
    }
  }
  return {
    safe: text.slice(0, text.length - pendingLength),
    pending: text.slice(text.length - pendingLength),
    stopped: false,
  };
}

/**
 * Keeps recent client-supplied conversation turns. System messages are never
 * accepted from clients, and the current user message is always appended once.
 */
function buildConversationHistory(rawHistory: unknown, latestUserMessage: string): ChatHistoryMessage[] {
  if (!Array.isArray(rawHistory)) {
    return [{ role: 'user', content: latestUserMessage }];
  }

  const valid: ChatHistoryMessage[] = [];
  for (const item of rawHistory) {
    if (!item || typeof item !== 'object') continue;
    const { role, content } = item as { role?: unknown; content?: unknown };
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') continue;
    const trimmedContent = content.trim();
    if (trimmedContent.length === 0 || trimmedContent.length > MAX_HISTORY_MESSAGE_CHARS) continue;
    valid.push({ role, content: trimmedContent });
  }

  // If `messages` already contains the current turn, discard it and append a
  // single trusted copy below. If no separate `message` was supplied, ignore
  // any malformed trailing assistant turn after the last user message.
  const lastUserIndex = valid.map((entry) => entry.role).lastIndexOf('user');
  const beforeCurrent =
    lastUserIndex >= 0 && valid[lastUserIndex]?.content === latestUserMessage
      ? valid.slice(0, lastUserIndex)
      : valid;

  const selected: ChatHistoryMessage[] = [];
  let characters = latestUserMessage.length;
  for (let index = beforeCurrent.length - 1; index >= 0; index--) {
    const entry = beforeCurrent[index];
    if (selected.length >= MAX_CONTEXT_MESSAGES - 1) break;
    if (characters + entry.content.length > MAX_HISTORY_CHARACTERS) break;
    characters += entry.content.length;
    selected.unshift(entry);
  }
  return [...selected, { role: 'user', content: latestUserMessage }];
}

// Provider circuit breakers. In-memory state gives instant local feedback;
// the OPEN timestamp is ALSO persisted to a Firestore doc on open and
// re-read (TTL-cached) by other instances, so a serverless fleet converges
// on the cooldown instead of N cold instances each burning a full AI
// timeout against a dead provider. Firestore and local memory can never
// disagree harmfully: values are monotonic openedAt timestamps and the
// cooldown check just expires them.
const BREAKER_THRESHOLD = 5;
const BREAKER_COOLDOWN_MS = 60_000;
// How often an instance re-reads the shared breaker doc. Together with the
// one-write-per-open cost, this bounds Firestore load at exactly zero while
// no breaker is open anywhere.
const BREAKER_SYNC_TTL_MS = 10_000;

interface BreakerState {
  consecutiveFailures: number;
  openedAt: number | null;
  lastSyncAt: number;
}

const breakers = new Map<string, BreakerState>();

function getModelBreaker(name: string): BreakerState {
  let state = breakers.get(name);
  if (!state) {
    state = { consecutiveFailures: 0, openedAt: null, lastSyncAt: 0 };
    breakers.set(name, state);
  }
  return state;
}

/** Shared breaker doc: one per provider model name. */
function breakerDocRef(name: string) {
  return db.collection('rateLimits').doc(`breaker:${name}`);
}

/**
 * Best-effort adoption of a cooldown another instance opened. Gets the doc
 * at most once per BREAKER_SYNC_TTL_MS per model and only moves the local
 * cooldown EARLIER (monotonic openedAt), so a stale or lost doc can never
 * re-close an open breaker locally.
 */
function maybeSyncBreakerFromShared(name: string): void {
  const state = getModelBreaker(name);
  const now = Date.now();
  if (state.lastSyncAt !== 0 && now - state.lastSyncAt < BREAKER_SYNC_TTL_MS) return;
  state.lastSyncAt = now;
  void breakerDocRef(name)
    .get()
    .then((snap) => {
      const shared = (snap.data() || {}) as { openedAt?: unknown };
      const sharedOpenedAt =
        typeof shared.openedAt === 'number' && Number.isFinite(shared.openedAt)
          ? shared.openedAt
          : 0;
      if (sharedOpenedAt > (state.openedAt ?? 0)) {
        state.openedAt = sharedOpenedAt;
      }
    })
    .catch((error: unknown) => {
      // Sync is best-effort: the per-instance breaker still functions.
      console.error(`[chat] Breaker state sync failed for ${name}:`, error);
    });
}

/** Best-effort persistence of a locally-opened breaker for other instances. */
function persistBreakerOpen(name: string, openedAt: number): void {
  void breakerDocRef(name)
    .set({ openedAt, updatedAt: openedAt }, { merge: true })
    .catch((error: unknown) => {
      console.error(`[chat] Breaker state persist failed for ${name}:`, error);
    });
}

/** True when the breaker is open (skip this model until cooldown passes). */
function isModelSkipped(name: string): boolean {
  maybeSyncBreakerFromShared(name);
  const state = getModelBreaker(name);
  if (state.openedAt === null) return false;
  if (Date.now() - state.openedAt >= BREAKER_COOLDOWN_MS) {
    // Cooldown elapsed: allow a probe request through (half-open).
    return false;
  }
  return true;
}

function recordModelResult(name: string, ok: boolean): void {
  const state = getModelBreaker(name);
  if (ok) {
    state.consecutiveFailures = 0;
    state.openedAt = null;
    return;
  }
  state.consecutiveFailures += 1;
  if (state.consecutiveFailures >= BREAKER_THRESHOLD) {
    const wasOpen = state.openedAt !== null;
    state.openedAt = Date.now();
    if (!wasOpen) {
      console.warn(`[chat] Circuit breaker OPEN for ${name} (${BREAKER_THRESHOLD} consecutive failures)`);
      // Publish the cooldown so other instances skip the dead provider too.
      persistBreakerOpen(name, state.openedAt);
    }
  }
}

interface ModelAttempt {
  ok: boolean;
  status?: number;
  errorData?: unknown;
  reply?: string;
}

/** Single completion attempt. Never throws — failures are returned. */
async function callModel(
  target: ModelTarget,
  messages: { role: string; content: string }[],
  clientGoneSignal?: AbortSignal
): Promise<ModelAttempt> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  // Abort the fetch when the client hangs up — no paid tokens for an unread reply.
  const onClientGone = () => controller.abort();
  if (clientGoneSignal) {
    if (clientGoneSignal.aborted) controller.abort();
    else clientGoneSignal.addEventListener('abort', onClientGone, { once: true });
  }
  try {
    if (!target.apiKey) {
      return { ok: false, status: undefined, errorData: `missing API key for ${target.name}` };
    }
    const response = await fetch(target.baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${target.apiKey}`,
      },
      body: JSON.stringify({
        model: target.model,
        messages,
        max_tokens: MAX_TOKENS,
        temperature: 0.8,
        ...(target.extraBody || {}),
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      return { ok: false, status: response.status, errorData };
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return {
      ok: true,
      reply: removeModelContinuation(data.choices?.[0]?.message?.content?.trim() ?? ''),
    };
  } catch (error) {
    return { ok: false, status: undefined, errorData: error };
  } finally {
    clearTimeout(timer);
    if (clientGoneSignal) clientGoneSignal.removeEventListener('abort', onClientGone);
  }
}

// A new model may take over only before any visible output. Never splice
// two answers together or send a healthy request to multiple providers.
async function generateReply(
  targets: ModelTarget[],
  messages: { role: string; content: string }[],
  signal: AbortSignal,
  directReply: string | undefined,
  check: (reply: string) => string,
  onToken?: (token: string) => void
): Promise<{ target: Pick<ModelTarget, 'name' | 'model'>; reply: string } | null> {
  if (directReply && !signal.aborted) {
    const reply = check(directReply);
    onToken?.(reply);
    return { target: { name: 'server', model: 'chat-facts' }, reply };
  }
  for (const target of targets) {
    if (signal.aborted) break;
    const chunks: string[] = [];
    const result = onToken
      ? await streamAttempt(target, messages, {
          signal,
          onToken: text => chunks.push(text),
        })
      : await callModel(target, messages, signal);
    if (signal.aborted) break;
    const reply = result.ok && result.reply?.trim() ? result.reply : '';
    recordModelResult(target.name, Boolean(reply));
    if (reply) {
      const safe = check(reply);
      if (onToken) {
        if (safe === reply && chunks.join('') === safe) chunks.forEach(onToken);
        else onToken(safe);
      }
      return { target, reply: safe };
    }
    console.warn('[chat] Model failed', target.model, result.status ?? 'network/timeout');
    if (chunks.length) break;
  }
  return null;
}

/** True when the client asked for token streaming (progressive render). */
function wantsStream(req: Request): boolean {
  const query = (req.query || {}) as Record<string, unknown>;
  if (query.stream === '1' || query.stream === 'true') return true;
  const accept = req.headers.accept || '';
  return accept.includes('text/event-stream');
}

/** Streams only visible text, filtering split model control markers. */
async function streamAttempt(
  target: ModelTarget,
  messages: { role: string; content: string }[],
  opts: {
    signal?: AbortSignal;
    onToken: (token: string) => void;
  }
): Promise<ModelAttempt> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  const onExternalAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    if (!target.apiKey) {
      return { ok: false, status: undefined, errorData: `missing API key for ${target.name}` };
    }
    let response: globalThis.Response;
    try {
      response = await fetch(target.baseUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${target.apiKey}`,
        },
        body: JSON.stringify({
          model: target.model,
          messages,
          max_tokens: MAX_TOKENS,
          temperature: 0.8,
          stream: true,
          ...(target.extraBody || {}),
        }),
        signal: controller.signal,
      });
    } catch (error: unknown) {
      return { ok: false, status: undefined, errorData: error };
    }

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      return { ok: false, status: response.status, errorData };
    }
    const body = response.body;
    if (!body) {
      return { ok: false, status: response.status, errorData: 'empty stream body' };
    }

    let full = '';
    let buffer = '';
    let pendingControlToken = '';
    const decoder = new TextDecoder();
    const stream = body as unknown as AsyncIterable<Uint8Array>;
    const forwardSafeText = (text: string): void => {
      if (!text || (!full && !text.trim())) return;
      full += text;
      opts.onToken(text);
    };
    const handleDelta = (delta: string): boolean => {
      const split = splitSafeStreamText(pendingControlToken + delta);
      pendingControlToken = split.pending;
      forwardSafeText(split.safe);
      return split.stopped;
    };
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice('data:'.length).trim();
        if (payload === '[DONE]') {
          // Some providers leave the HTTP connection open after the final event.
          forwardSafeText(pendingControlToken);
          return { ok: full.length > 0, reply: full };
        }
        let delta = '';
        try {
          const parsed = JSON.parse(payload) as {
            error?: unknown;
            choices?: Array<{ delta?: { content?: string }; finish_reason?: string }>;
          };
          if (parsed.error || parsed.choices?.[0]?.finish_reason === 'error') return { ok: false };
          delta = parsed.choices?.[0]?.delta?.content ?? '';
        } catch {
          continue;
        }
        if (delta && handleDelta(delta)) {
          // Do not forward model control tokens or their continuation.
          controller.abort();
          return { ok: full.length > 0, reply: full };
        }
      }
    }
    // Flush any trailing buffered line (non-chunked test doubles).
    const tail = buffer.trim();
    if (tail.startsWith('data:')) {
      const payload = tail.slice('data:'.length).trim();
      if (payload && payload !== '[DONE]') {
        try {
          const parsed = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string } }>;
          };
          const delta = parsed.choices?.[0]?.delta?.content ?? '';
          if (delta && handleDelta(delta)) return { ok: full.length > 0, reply: full };
        } catch {
          // ignore trailing garbage
        }
      }
    }
    // A harmless partial marker at the end is ordinary text, so release it.
    forwardSafeText(pendingControlToken);
    return { ok: full.length > 0, reply: full };
  } catch (error) {
    return { ok: false, status: undefined, errorData: error };
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onExternalAbort);
  }
}

/** Sends JSON unless the socket is already gone. */
function sendJson(res: Response, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.status(status).json(payload);
}

// Overlap the read-only plan lookup with the age check. Never share a plan
// between requests or start trials, charge quota, or call AI before eligibility.
export function prefetchChatPlan(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const user = req.user!;
  const plan = getPlanState(user.uid, user.developer === true);
  // The age or input gate may end this request without awaiting the lookup.
  void plan.catch(() => undefined);
  res.locals.chatPlan = plan;
  next();
}

export async function stopChatHandler(req: Request, res: Response): Promise<void> {
  const { turnId, threadId } = req.body ?? {};
  if (!validTurn(turnId, threadId, false)) {
    res.status(400).end();
    return;
  }
  const uid = (req as AuthenticatedRequest).user!.uid;
  const ref = db.collection('users').doc(uid).collection('chatTurns').doc(turnId);
  try {
    // Race the same owner check used by the atomic transcript/quota commit.
    await db.runTransaction(async tx => {
      const data = (await tx.get(ref)).data();
      if (data?.owner && data.threadId === threadId && !data.charged) {
        tx.set(ref, { stopped: true, owner: null, until: 0 }, { merge: true });
      }
    });
    res.status(204).end();
  } catch {
    res.status(503).end();
  }
}

export function chatSendHandler(req: Request, res: Response): Promise<void> {
  // Only saved, idempotent turns can finish independently of the transport.
  const persist = validTurn(req.body?.turnId, req.body?.threadId, false);
  const task = runChat(req, res, persist);
  if (persist) waitUntil(task);
  return task;
}

async function runChat(req: Request, res: Response, persist: boolean): Promise<void> {
  const clientGone = new AbortController();
  const onResponseClose = () => {
    if (!persist && !res.writableEnded) clientGone.abort();
  };
  res.on('close', onResponseClose);
  const session: { turn?: ChatTurn } = {};
  try {
    await handleChatSend(req as AuthenticatedRequest, res, clientGone.signal, session);
  } catch {
    console.error('[chat] Unable to complete request');
    if (!res.headersSent) sendJson(res, 503, { error: 'Unable to complete chat request' });
    else if (!res.writableEnded && !res.destroyed) res.end('data: {"error":"Chat interrupted"}\n\n');
  } finally {
    res.removeListener('close', onResponseClose);
    await session.turn?.release().catch(() => console.warn('[chat] Turn release deferred to expiry'));
  }
}

async function handleChatSend(
  req: AuthenticatedRequest,
  res: Response,
  clientGoneSignal: AbortSignal,
  session: { turn?: ChatTurn }
): Promise<void> {
  // uid is always taken from the verified Firebase token — never from the body/query.
  const uid = req.user!.uid;
  const isDeveloper = req.user!.developer === true;
  const body = (req.body || {}) as {
    message?: unknown;
    turnId?: string;
    threadId?: string;
    messages?: unknown;
    personality?: unknown;
    religionSubType?: unknown;
  };

  // --- Input validation (with legacy-app compatibility) ---
  // Clients may send a current `message` plus recent `messages` history.
  // History is capped before parsing so one request cannot create an
  // unbounded model context.
  if (Array.isArray(body.messages) && body.messages.length > MAX_LEGACY_MESSAGES) {
    sendJson(res, 400, { error: 'Too many messages in one request' });
    return;
  }
  let rawMessage: unknown = body.message;
  if (rawMessage === undefined && Array.isArray(body.messages) && body.messages.length > 0) {
    const legacyMessages = body.messages as Array<{ role?: unknown; content?: unknown } | null>;
    // Legacy apps sent full alternating history — prefer the latest user turn.
    for (let i = legacyMessages.length - 1; i >= 0; i--) {
      const entry = legacyMessages[i];
      if (entry && typeof entry.content === 'string' && entry.role === 'user') {
        rawMessage = entry.content;
        break;
      }
    }
  }

  if (typeof rawMessage !== 'string') {
    sendJson(res, 400, { error: 'message must be a string' });
    return;
  }
  const trimmed = rawMessage.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_MESSAGE_LENGTH) {
    sendJson(res, 400, { error: `message must be 1-${MAX_MESSAGE_LENGTH} characters` });
    return;
  }

  // Personality: omitted defaults to Brother (a FREE persona, so a request
  // without one never hits the plan gate); explicitly invalid is rejected.
  // Legacy shorthand BestFriend is coerced so old app versions and stored
  // values keep working. "Guide_<religion>" selects Guide with that overlay.
  let personality: PersonalityType = 'Brother';
  let religionSubType: string | undefined =
    typeof body.religionSubType === 'string' ? body.religionSubType : undefined;

  const requestedPersonality =
    typeof body.personality === 'string'
      ? (PERSONALITY_ALIASES[body.personality] ?? body.personality)
      : body.personality;
  const guideAlias =
    typeof requestedPersonality === 'string' && requestedPersonality.startsWith('Guide_')
      ? requestedPersonality
      : null;

  // Removed personas (old app builds may still send them): a clear
  // "please update" message that old builds show as-is in the chat.
  const retiredLabel = getRetiredPersonalityLabel(requestedPersonality);
  if (retiredLabel) {
    sendJson(res, 400, {
      error: `The ${retiredLabel} persona is no longer available. Please update the app to the latest version.`,
      code: 'persona_retired',
    });
    return;
  }

  if (requestedPersonality !== undefined && !guideAlias) {
    if (
      typeof requestedPersonality !== 'string' ||
      !PERSONALITIES.includes(requestedPersonality as PersonalityType)
    ) {
      sendJson(res, 400, {
        error: `Invalid personality. Valid options: ${PERSONALITIES.join(', ')}`,
      });
      return;
    }
    personality = requestedPersonality as PersonalityType;
  }

  if (guideAlias) {
    personality = 'Guide';
    const aliasReligion = guideAlias.slice('Guide_'.length).toLowerCase();
    const canonicalReligion = RELIGION_ALIASES[aliasReligion] ?? aliasReligion;
    // Unknown suffix: plain Guide (buildSystemPrompt falls back to spiritual).
    religionSubType = RELIGION_KEYS.includes(canonicalReligion) ? canonicalReligion : undefined;
  }

  // religionSubType is user input injected into the system prompt — allowlist
  // only, after alias resolution (muslim -> islamic).
  if (religionSubType !== undefined) {
    const lowered = religionSubType.toLowerCase();
    const canonical = RELIGION_ALIASES[lowered] ?? lowered;
    if (!RELIGION_KEYS.includes(canonical)) {
      sendJson(res, 400, { error: 'Invalid religionSubType' });
      return;
    }
    religionSubType = canonical;
  }

  // Stranger is anonymous and topic-only: faith overlays are dropped so a
  // client can't smuggle them in.
  const isStranger = isStrangerPersonality(personality);
  if (body.turnId !== undefined && !validTurn(body.turnId, body.threadId, isStranger)) {
    sendJson(res, 400, { error: 'Invalid chat turn' });
    return;
  }
  if (isStranger) {
    religionSubType = undefined;
  }

  // Persona gating runs before anything billable. A 403 consumes no quota
  // and calls no provider.
  const t0 = Date.now();
  let planState: UserMessageState;
  try {
    planState = await (res.locals?.chatPlan ?? getPlanState(uid, isDeveloper));
    // A brand-new account may chat before the app ever fetched its plan:
    // start its automatic 7-day trial now (only never-trialed free accounts
    // reach this, so established users pay nothing extra).
    if (!isDeveloper && planState.plan === DEFAULT_PLAN && !planState.trialUsed) {
      if (await ensureAutoTrial(uid, req.user!.email, isDeveloper)) {
        planState = await getPlanState(uid, isDeveloper);
      }
    }
  } catch (error) {
    console.error(`[chat uid=${uid}] Plan lookup failed:`, error);
    sendJson(res, 500, { error: 'Internal server error' });
    return;
  }
  const plan: PlanType = planState.plan;
  const tPlan = Date.now();
  if (!isPersonaAllowedForState(planState, personality)) {
    // `requiredPlan` is only meaningful for old clients; the app now unlocks
    // personas by subscribing to them individually.
    const requiredPlan = getRequiredPlan(personality) ?? 'pro';
    sendJson(res, 403, {
      error: `The ${personality} personality isn't part of your plan. Subscribe to it to unlock it.`,
      code: 'persona_locked',
      plan,
      personality,
      requiredPlan,
      subscribable: true,
    });
    return;
  }

  // --- Env guard ---
  const targets = getModelTargets();
  if (!targets.length) {
    console.error(`[chat uid=${uid}] Missing OPENROUTER_API_KEY and GROQ_API_KEY env vars`);
    sendJson(res, 503, { error: 'AI service unavailable', code: 'ai_key_missing' });
    return;
  }

  // --- Throttles (independent, so run in parallel) ---
  // They run after persona gating so a 403 never burns rate-limit budget.
  const throttleIp = extractClientIp(req);
  const [ipThrottleResult, abuseLimitResult] = await Promise.all([
    (async (): Promise<unknown> => {
      if (!throttleIp) return 'ok';
      try {
        await enforceChatIpThrottle(throttleIp);
        return 'ok';
      } catch (error) {
        return error;
      }
    })(),
    (async (): Promise<unknown> => {
      try {
        await consumeRateLimit(`chat:${uid}`, CHAT_RATE_LIMIT_MAX, CHAT_RATE_LIMIT_WINDOW_MS);
        return 'ok';
      } catch (error) {
        return error;
      }
    })(),
  ]);
  const tChecks = Date.now();

  // --- Per-IP throttle (caps farming across fresh accounts) ---
  if (ipThrottleResult instanceof RateLimitExceededError) {
    sendJson(res, 429, {
      limitReached: true,
      error: 'Too many requests, try again later',
      code: 'ip_rate_limited',
      nextRefreshAt: Date.now() + ipThrottleResult.retryAfterMs,
      showRefillTimer: false,
    });
    return;
  }
  if (ipThrottleResult !== 'ok') {
    console.error('[chat] IP throttle check failed (allowing request):', ipThrottleResult);
  }

  // --- Abuse rate limit (fail-open; plan quota still caps usage) ---
  if (abuseLimitResult instanceof RateLimitExceededError) {
    sendJson(res, 429, {
      limitReached: true,
      error: 'Too many requests, try again later',
      nextRefreshAt: Date.now() + abuseLimitResult.retryAfterMs,
      showRefillTimer: false,
    });
    return;
  }
  if (abuseLimitResult !== 'ok') {
    console.error(`[chat uid=${uid}] Rate limit check failed (allowing request):`, abuseLimitResult);
  }

  const conversationHistory = isStranger
    ? [{ role: 'user' as const, content: trimmed }]
    : buildConversationHistory(body.messages, trimmed);

  // Detect urgent needs before discarding any untrusted content.
  const userTurns = conversationHistory.filter(entry => entry.role === 'user').map(entry => entry.content);
  const safetyRisks = detectSafetyRisks(trimmed, userTurns.slice(-SAFETY_LOOKBACK_MESSAGES));
  const urgent = safetyRisks.length > 0;
  const blocked = blockedChatText(trimmed);
  if (blocked && !urgent) {
    sendJson(res, 400, { error: 'Please rephrase your message without scripts, queries or requests for private instructions.' });
    return;
  }
  const language = chatLanguage(trimmed);
  const now = indiaNow(new Date());
  const systemPrompt = buildSystemPrompt(personality, religionSubType, safetyRisks, trimmed, language, now);
  const check = (reply: string) => checkedReply(reply, systemPrompt, urgent);
  const quotaConfig = PLAN_CONFIG[planState.plan];
  const atLimit = !planState.unlimited && planState.messageCount >= quotaConfig.limit;
  const turn = body.turnId
    ? new ChatTurn(uid, body.turnId, body.threadId, personality, religionSubType, conversationHistory,
        blocked ? '[Message hidden by safety filter]' : trimmed)
    : undefined;
  let resumed = false;
  if (turn) {
    session.turn = turn;
    const claim = await turn.claim(atLimit);
    resumed = claim.code === 'claimed';
    if (claim.code === 'replay' && typeof claim.reply === 'string') {
      sendJson(res, 200, { reply: check(claim.reply), personality, historySaved: true });
      return;
    }
    if (claim.code !== 'claimed' && claim.code !== 'limit') {
      sendJson(res, 409, { code: claim.code, error: 'Chat turn unavailable' });
      return;
    }
  }
  if (atLimit && !resumed) {
    await writeAppLog({
      event: 'chat_quota_exhausted',
      level: 'warn',
      route: '/api/chat',
      uid,
      status: 429,
      detail: { plan: planState.plan, personality, messagesUsed: planState.messageCount },
    });
    sendJson(res, 429, {
      limitReached: true,
      code: 'quota_exhausted',
      nextRefreshAt:
        getNextRefreshAt(planState.plan, planState) ?? Date.now() + quotaConfig.refreshMs,
      showRefillTimer: true,
      messagesUsed: Math.max(0, planState.messageCount),
      messagesTotal: quotaConfig.limit,
      quotaPercent: getQuotaUsageFraction(planState.messageCount, quotaConfig.limit),
    });
    return;
  }

  // Safety check on this message AND the person's recent earlier ones: a
  // follow-up like "was it good?" carries no alarming word of its own, but it
  // answers "I killed someone", so the risk stays active for several turns.
  // The message text is never logged, only the category.
  if (safetyRisks.length > 0) {
    logAppEvent({
      event: 'safety_flag',
      level: 'warn',
      route: '/api/chat',
      uid,
      detail: { risks: safetyRisks, personality },
    });
  }

  const safeHistory = conversationHistory.filter(entry => !blockedChatText(entry.content));
  if (blocked) safeHistory.push({ role: 'user', content: 'I need support with an urgent safety concern.' });
  const directReply = urgent ? undefined : factualReply(safeHistory.filter(e => e.role === 'user').map(e => e.content), now);
  // Keep the mixed-language phrasing consistent across all three models.
  if (language && !safetyRisks.length) {
    for (const target of targets) target.extraBody = { ...target.extraBody, temperature: 0.35 };
  }
  const messages = [
    { role: 'system' as const, content: systemPrompt },
    ...safeHistory,
  ];

  // --- Streaming fast path (?stream=1 or SSE accept) ---
  if (wantsStream(req) && !res.destroyed) {
    await handleStreamedChat(res, {
      turn,
      directReply,
      check,
      uid,
      personality,
      religionSubType,
      isStranger,
      messages,
      targets,
      clientGoneSignal,
      t0,
      tPlan,
      tChecks,
      isDeveloper,
    });
    return;
  }

  const result = await generateReply(targets, messages, clientGoneSignal, directReply, check);
  const usedTarget = result?.target;
  const reply = result?.reply;

  // Client gave up — no quota consumed, nothing to deliver.
  if (clientGoneSignal.aborted) {
    console.warn(`[chat uid=${uid}] Client disconnected before reply — not consuming quota`);
    logAppEvent({
      event: 'chat_client_disconnect',
      level: 'warn',
      route: '/api/chat',
      uid,
      detail: { personality, streamed: false },
    });
    return;
  }

  if (!reply) {
    console.error(
      `[chat uid=${uid}] No reply from any provider (attempts=${targets.length}) — returning 503 ai_upstream_error`
    );
    await writeAppLog({
      event: 'chat_upstream_error',
      level: 'error',
      route: '/api/chat',
      uid,
      status: 503,
      durationMs: Date.now() - t0,
      detail: { attempts: targets.length, personality, streamed: false },
    });
    sendJson(res, 503, { error: 'AI service unavailable', code: 'ai_upstream_error' });
    return;
  }
  if (usedTarget) {
    const tAi = Date.now();
    console.log(
      `[chat uid=${uid}] Reply served by ${usedTarget.name} (${usedTarget.model}) ` +
        `timings plan=${tPlan - t0}ms checks=${tChecks - tPlan}ms ai=${tAi - tChecks}ms total=${tAi - t0}ms`
    );
  }

  // Post-reply event log: fire-and-forget so it never delays the response.
  logAppEvent({
    event: 'chat_reply',
    route: '/api/chat',
    uid,
    status: 200,
    durationMs: Date.now() - t0,
    detail: {
      model: usedTarget?.name ?? null,
      replyLength: reply.length,
      personality,
      religionSubType: religionSubType ?? null,
      isStranger,
      isDeveloper,
    },
  });

  if (turn) await consumeMessage(uid, isDeveloper, turn, reply);
  sendJson(res, 200, {
    ...(turn && !isStranger ? { historySaved: true } : {}),
    reply,
    personality,
    religionSubType: religionSubType ?? null,
    ...(isStranger
      ? { isStranger: true, anonymous: true, storeHistory: false, noHistory: true }
      : {}),
    // Legacy OpenAI-style shape alongside `reply` for old app builds.
    choices: [{ message: { role: 'assistant' as const, content: reply } }],
  });

  if (turn) return;
  // Quota is persisted after the reply is flushed (TTFB unaffected) but
  // awaited — otherwise serverless freeze can drop the increment. The
  // pre-AI gate above is the instant 429; this is pure accounting.
  try {
    await consumeMessage(uid, isDeveloper);
  } catch (error: unknown) {
    if (error instanceof LimitReachedError) {
      console.warn(`[chat uid=${uid}] Quota filled during generation (reply already sent)`);
      return;
    }
    console.error(`[chat uid=${uid}] Message quota consume failed:`, error);
  }
}

interface StreamContext {
  turn?: ChatTurn;
  directReply: string | undefined;
  check: (reply: string) => string;
  uid: string;
  personality: PersonalityType;
  religionSubType: string | undefined;
  isStranger: boolean;
  messages: { role: string; content: string }[];
  targets: ModelTarget[];
  clientGoneSignal: AbortSignal;
  t0: number;
  tPlan: number;
  tChecks: number;
  isDeveloper: boolean;
}

/**
 * Token-streaming variant. Events: { token } per chunk, then
 * { done, reply, personality, choices }, then [DONE]. Failures arrive as an
 * { error, code } event (headers already sent as 200).
 */
async function handleStreamedChat(res: Response, ctx: StreamContext): Promise<void> {
  const { uid, personality, religionSubType, isStranger, messages, isDeveloper } = ctx;
  const { targets, clientGoneSignal } = ctx;
  if (clientGoneSignal.aborted) return;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const flushable = res as unknown as { flushHeaders?: () => void };
  if (typeof flushable.flushHeaders === 'function') flushable.flushHeaders();

  const sendEvent = (data: unknown): void => {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(data)}\n\n`);
  };
  const endStream = (): void => {
    if (!res.writableEnded && !res.destroyed) {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  };

  let fullReply = '';
  // Send the first text immediately. Combine small bursts into one SSE frame
  // so slow links carry fewer JSON wrappers and the phone renders less often.
  let pendingText = '';
  let lastFlushAt = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const flushText = (): void => {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    if (pendingText && !clientGoneSignal.aborted) {
      sendEvent({ token: pendingText });
      lastFlushAt = Date.now();
    }
    pendingText = '';
  };
  let firstTokenAt = 0;
  try {
    const saved = ctx.turn && !isStranger;
    const generation = new AbortController();
    const stopBeforeFirstToken = () => { if (!fullReply) generation.abort(); };
    const signal = ctx.turn ? generation.signal : clientGoneSignal;
    if (ctx.turn) clientGoneSignal.addEventListener('abort', stopBeforeFirstToken, { once: true });
    const result = await generateReply(targets, messages, signal, ctx.directReply, ctx.check, token => {
      const first = !fullReply;
      if (first) firstTokenAt = Date.now();
      fullReply += token;
      pendingText += token;
      if (saved) return;
      const remaining = 40 - (Date.now() - lastFlushAt);
      if (first || remaining <= 0) flushText();
      else if (!flushTimer) flushTimer = setTimeout(flushText, remaining);
    });
    clientGoneSignal.removeEventListener('abort', stopBeforeFirstToken);
    if (!saved) flushText();

    if (clientGoneSignal.aborted) {
      // Tokens were already streamed (provider billed, user saw value), so
      // the quota still counts — otherwise aborts after the first token
      // would farm free previews.
      if (fullReply && (!ctx.turn || result)) {
        try {
          await consumeMessage(uid, isDeveloper, ctx.turn, result?.reply);
        } catch (error: unknown) {
          if (!(error instanceof LimitReachedError)) {
            console.error(`[chat uid=${uid}] Message quota consume failed:`, error);
          }
        }
      } else {
        console.warn(`[chat uid=${uid}] Client disconnected mid-stream — not consuming quota`);
      }
      return;
    }

    if (!result) {
      console.error(
        `[chat uid=${uid}] No stream reply from any provider — sending error event`
      );
      await writeAppLog({
        event: 'chat_upstream_error',
        level: 'error',
        route: '/api/chat',
        uid,
        status: 200,
        detail: { personality, streamed: true, attempts: targets.length },
      });
      sendEvent({ error: 'AI service unavailable', code: 'ai_upstream_error' });
      endStream();
      return;
    }
    const won = result.target;
    const tAi = Date.now();
    const ttft = firstTokenAt > 0 ? firstTokenAt - ctx.tChecks : tAi - ctx.tChecks;
    console.log(
      `[chat uid=${uid}] Stream reply by ${won.name} (${won.model}) ` +
        `timings plan=${ctx.tPlan - ctx.t0}ms checks=${ctx.tChecks - ctx.tPlan}ms ` +
        `ttft=${ttft}ms total=${tAi - ctx.t0}ms`
    );

    logAppEvent({
      event: 'chat_reply',
      route: '/api/chat',
      uid,
      status: 200,
      durationMs: tAi - ctx.t0,
      detail: {
        model: won.name,
        replyLength: fullReply.length,
        ttftMs: ttft,
        personality,
        religionSubType: religionSubType ?? null,
        isStranger,
        isDeveloper,
        streamed: true,
      },
    });

    // A Stop that wins the commit must not expose an uncharged saved answer.
    try {
      await consumeMessage(uid, isDeveloper, ctx.turn, fullReply);
    } catch (error: unknown) {
      if (ctx.turn) {
        sendEvent({ error: 'Unable to complete chat request' });
        endStream();
        return;
      }
      if (error instanceof LimitReachedError) {
        console.warn(`[chat uid=${uid}] Quota filled during generation (stream already sent)`);
      } else {
        console.error(`[chat uid=${uid}] Message quota consume failed:`, error);
      }
    }

    if (saved) flushText();
    sendEvent({
      done: true,
      ...(ctx.turn && !isStranger ? { historySaved: true } : {}),
      reply: fullReply,
      personality,
      religionSubType: religionSubType ?? null,
      ...(isStranger
        ? { isStranger: true, anonymous: true, storeHistory: false, noHistory: true }
        : {}),
      choices: [{ message: { role: 'assistant' as const, content: fullReply } }],
    });
    endStream();
  } finally {
    clearTimeout(flushTimer);
  }
}
