import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from './authMiddleware';
import { hasAdultEligibility } from '../services/ageEligibilityService';

/** Blocks all account features until the server has confirmed an adult age record. */
export async function requireAdultEligibility(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (await hasAdultEligibility(req.user!.uid)) {
      next();
      return;
    }
    res.status(403).json({
      code: 'age_verification_required',
      error: 'Confirm that you are 18 or older to use SafeSpace.',
    });
  } catch (error) {
    console.error('[age-eligibility] Eligibility check failed:', error);
    res.status(503).json({ error: 'Age eligibility check is temporarily unavailable.' });
  }
}
