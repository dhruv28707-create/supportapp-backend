import { Response } from 'express';
import { checkAndResetOnly } from '../services/messageService';
import { ensureAutoTrial } from '../services/autoTrailService';
import { buildQuotaView } from '../services/quotaView';
import { DEFAULT_PLAN } from '../constants';
import { AuthenticatedRequest } from '../middleware/authMiddleware';

export async function getUserPlanHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  // uid is always taken from the verified Firebase token — never from the client.
  const uid = req.user!.uid;
  const startedAt = Date.now();

  try {
    const developer = req.user!.developer === true;
    let state = await checkAndResetOnly(uid, developer);

    // New accounts get their 7-day Premium trial automatically on first
    // contact; only never-trialed free accounts pay for the extra check.
    if (!developer && state.plan === DEFAULT_PLAN && !state.trialUsed) {
      if (await ensureAutoTrial(uid, req.user!.email, developer)) {
        state = await checkAndResetOnly(uid, developer);
      }
    }

    // Handler time only (auth check and cold start are outside it): compare
    // with the total in Vercel's logs to see where a slow start-up goes.
    console.log(`[plan] uid=${uid.slice(0, 8)} handler=${Date.now() - startedAt}ms`);

    res.json({
      ...buildQuotaView(state),
      // Kept for older clients: the manual "Start free trial" CTA is gone
      // because the trial now starts by itself.
      trialAvailable: false,
    });
  } catch (error) {
    console.error('User plan error:', error);
    res.status(500).json({ error: 'Failed to fetch plan' });
  }
}