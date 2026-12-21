import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/authMiddleware';
import {
  assessDateOfBirth,
  hasAdultEligibility,
  InvalidDateOfBirthError,
  recordAdultEligibility,
  UnderageError,
} from '../services/ageEligibilityService';

export async function getAgeEligibilityHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const eligible = await hasAdultEligibility(req.user!.uid);
  res.json({ eligible });
}

export async function recordAgeEligibilityHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const eligibility = assessDateOfBirth(req.body?.dateOfBirth);
    await recordAdultEligibility(req.user!.uid, eligibility);
    res.status(201).json({ eligible: true });
  } catch (error) {
    if (error instanceof UnderageError) {
      res.status(403).json({
        code: 'underage',
        error:
          'SafeSpace is only for adults aged 18 or older. We do not provide accounts for children because processing their personal data requires verifiable parent or guardian consent under the DPDP Act, 2023.',
      });
      return;
    }
    if (error instanceof InvalidDateOfBirthError) {
      res.status(400).json({ code: 'invalid_date_of_birth', error: error.message });
      return;
    }
    throw error;
  }
}
