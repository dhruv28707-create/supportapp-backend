import { Response } from 'express';
import { checkAndResetOnly } from '../services/messageService';
import { ensureAutoTrial } from '../services/autoTrailService';
import { buildQuotaView } from '../services/quotaView';
import { DEFAULT_PLAN } from '../constants';
import { AuthenticatedRequest } from '../middleware/authMiddleware';

/**
 * GET /api/user/usage — quota numbers for the Settings > Usage screen.
 * Same data as /api/user/plan (kept for compat) plus uiHints telling the app
 * to keep quota UI out of lobby + chat.
 */
export async function getUsageHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const uid = req.user!.uid;
  const startedAt = Date.now();

  try {
    const developer = req.user!.developer === true;
    let state = await checkAndResetOnly(uid, developer);

    if (!developer && state.plan === DEFAULT_PLAN && !state.trialUsed) {
      if (await ensureAutoTrial(uid, req.user!.email, developer)) {
        state = await checkAndResetOnly(uid, developer);
      }
    }

    // Handler time only (auth check and cold start are outside it): compare
    // with the total in Vercel's logs to see where a slow start-up goes.
    console.log(`[usage] uid=${uid.slice(0, 8)} handler=${Date.now() - startedAt}ms`);

    res.json({
      ...buildQuotaView(state),
      trialAvailable: false,
      uiHints: {
        showQuotaInUsageOnly: true,
        hideQuotaInLobby: true,
        hideQuotaInChat: true,
      },
    });
  } catch (error) {
    console.error('Usage error:', error);
    res.status(500).json({ error: 'Failed to fetch usage' });
  }
}