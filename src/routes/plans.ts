import { Request, Response } from 'express';
import { getPlanOptions } from '../constants';

/** Older clients can display Free. Paid selections use /api/pricing. */
export async function plansHandler(_req: Request, res: Response): Promise<void> {
  res.json({
    currency: 'INR',
    options: getPlanOptions(),
  });
}
