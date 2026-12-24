import { Request, Response, NextFunction } from 'express';
import { appCheck } from '../config/firebaseAdmin';

export type AppCheckResult = 'valid' | 'invalid' | 'missing';

export function isAppCheckEnforced(): boolean {
  return process.env.ENABLE_APP_CHECK === 'true';
}

export async function verifyAppCheckToken(req: Request, consume: boolean): Promise<AppCheckResult> {
  const token = req.headers['x-firebase-appcheck'];
  if (typeof token !== 'string' || token.length === 0) {
    return 'missing';
  }

  try {
    const result = await appCheck.verifyToken(token, { consume });
    if (consume && result.alreadyConsumed) return 'invalid';
    const allowed = process.env.APP_CHECK_APP_IDS?.split(',').map(id => id.trim()).filter(Boolean);
    if (allowed?.length && !allowed.includes(result.appId)) return 'invalid';
    return 'valid';
  } catch {
    console.warn('[app-check] Token verification failed');
    return 'invalid';
  }
}

export function checkApp(limitedUse: boolean) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const strict = process.env.APP_CHECK_REQUIRED === 'true';
    if (!strict && !isAppCheckEnforced()) return next();
    // Only the new OTP route requests a fresh limited-use token per attempt.
    const result = await verifyAppCheckToken(req, limitedUse && process.env.APP_CHECK_CONSUME === 'true');
    if (result !== 'valid') {
      console.warn('[app-check]', result, strict ? 'required' : 'rollout');
      if (strict || result === 'invalid') {
        res.status(403).json({ code: 'app_check_' + result, error: 'Could not verify this app. Update SafeSpace and retry.' });
        return;
      }
    }
    next();
  };
}
