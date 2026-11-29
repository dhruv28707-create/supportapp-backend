import { db } from '../config/firebaseAdmin';
import { DEFAULT_PLAN } from '../constants';
import { isDeveloperAccount } from './developerService';
import {
  SUBSCRIPTIONS_COLLECTION,
  startUltimateTrial,
  TrialGrant,
  TrialNotAllowedError,
} from './subscriptionService';
import { isTrialEligibleByAccountAge } from './trialEligibilityService';

/**
 * Automatic 7-day Premium trial for new accounts.
 *
 * Account creation happens in Firebase Auth on the client, so the backend
 * learns about a new user on their first authenticated request. Callers
 * (plan/usage reads and chat) invoke this ONLY when the user looks like a
 * never-trialed free account, so established users pay no extra reads.
 *
 * Safety is inherited from startUltimateTrial: the grant is one transaction
 * that re-checks the permanent `trialUsed` flag and the uid/email
 * `trialGuards` ledger, so concurrent calls (plan + chat racing at launch)
 * and delete-and-re-signup abuse still produce at most one trial. Account
 * age comes from the immutable Auth creation time (cached server-side), so
 * old accounts never receive a trial.
 *
 * Never throws: a failure here must not break the request that triggered it.
 * Returns the grant when one was just created, otherwise null.
 */
export async function ensureAutoTrial(
  uid: string,
  email: string | null | undefined,
  developerClaim?: boolean
): Promise<TrialGrant | null> {
  try {
    if (await isDeveloperAccount(uid, email ?? undefined, developerClaim)) return null;

    // Cheap pre-check; the transaction below is the real guard.
    const snap = await db.collection(SUBSCRIPTIONS_COLLECTION).doc(uid).get();
    const data = snap.exists ? snap.data() || {} : {};
    if (data.trialUsed === true) return null;
    if (typeof data.plan === 'string' && data.plan !== DEFAULT_PLAN) return null;

    if (!(await isTrialEligibleByAccountAge(uid))) return null;

    const grant = await startUltimateTrial(uid, email ?? null);
    console.log(`[auto-trial] 7-day trial granted uid=${uid.slice(0, 8)}`);
    return grant;
  } catch (error) {
    if (error instanceof TrialNotAllowedError) return null; // already trialed / subscribed
    console.error(`[auto-trial] Failed uid=${uid.slice(0, 8)}:`, error);
    return null;
  }
}