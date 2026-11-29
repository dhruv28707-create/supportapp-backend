import {
  PERSONALITIES,
  PLAN_CONFIG,
  getQuotaUsageFraction,
  getRefillThresholdCount,
  shouldShowRefillTimer,
} from '../constants';
import {
  UserMessageState,
  getNextRefreshAt,
  isPersonaAllowedForState,
} from './messageService';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * The plan/quota fields shared by GET /api/user/plan and GET /api/user/usage.
 * Everything the app shows (allowance, refill countdown, trial days, which
 * personas are unlocked) is derived here on the server from the same state
 * that chat enforces, so the UI can never disagree with what is allowed.
 */
export function buildQuotaView(state: UserMessageState, now = Date.now()) {
  const config = PLAN_CONFIG[state.plan];
  const limit = config.limit;
  const messageCount = state.messageCount;

  const isLimitReached = messageCount >= limit;
  const nextRefreshAt = getNextRefreshAt(state.plan, state);

  // Threshold plans show the countdown exactly while it is running (it
  // starts at 75% usage); the free plan keeps its original 75% display rule.
  const showRefillTimer =
    config.refillMode === 'threshold'
      ? state.refillStartedAt !== null || isLimitReached
      : shouldShowRefillTimer(messageCount, limit, isLimitReached);

  return {
    plan: state.plan,
    messagesRemaining: Math.max(0, limit - messageCount),
    messagesUsed: Math.max(0, messageCount),
    messagesTotal: limit,
    quotaPercent: getQuotaUsageFraction(messageCount, limit),
    refillThresholdMessages: getRefillThresholdCount(limit),
    refillStartedAt: state.refillStartedAt,
    nextRefreshAt,
    refillInMs: nextRefreshAt === null ? null : Math.max(0, nextRefreshAt - now),
    refreshHours: config.refreshMs / HOUR_MS,
    isLimitReached,
    showRefillTimer,
    expiresAt: state.expiresAt ? new Date(state.expiresAt).toISOString() : null,
    isTrial: state.isTrial,
    trialEndsAt: state.trialEndsAt,
    trialDaysRemaining:
      state.isTrial && state.trialEndsAt !== null
        ? Math.max(0, Math.ceil((state.trialEndsAt - now) / DAY_MS))
        : null,
    trialUsed: state.trialUsed,
    period: state.period,
    subscribedPersonas: state.personas,
    accessiblePersonas: PERSONALITIES.filter((p) => isPersonaAllowedForState(state, p)),
    isDeveloper: state.isDeveloper,
    unlimited: state.unlimited,
  };
}