import { db } from '../config/firebaseAdmin';

export const AGE_ELIGIBILITY_COLLECTION = 'accountEligibility';

export interface AgeEligibility {
  dateOfBirth: string;
  age: number;
}

export class InvalidDateOfBirthError extends Error {}
export class UnderageError extends Error {}

/** Parses an ISO calendar date without timezone shifts and calculates full years. */
export function assessDateOfBirth(value: unknown, today = new Date()): AgeEligibility {
  if (typeof value !== 'string') throw new InvalidDateOfBirthError('Enter a valid date of birth.');
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new InvalidDateOfBirthError('Enter a valid date of birth.');

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const birth = new Date(Date.UTC(year, month - 1, day));
  if (
    year < 1900 ||
    birth.getUTCFullYear() !== year ||
    birth.getUTCMonth() !== month - 1 ||
    birth.getUTCDate() !== day
  ) {
    throw new InvalidDateOfBirthError('Enter a valid date of birth.');
  }

  const nowYear = today.getUTCFullYear();
  const nowMonth = today.getUTCMonth();
  const nowDay = today.getUTCDate();
  let age = nowYear - year;
  if (nowMonth < month - 1 || (nowMonth === month - 1 && nowDay < day)) age -= 1;
  if (age < 0 || age > 130) throw new InvalidDateOfBirthError('Enter a valid date of birth.');
  if (age < 18) throw new UnderageError('SafeSpace is available only to adults aged 18 or older.');

  return { dateOfBirth: value, age };
}

export async function recordAdultEligibility(uid: string, eligibility: AgeEligibility): Promise<void> {
  await db.collection(AGE_ELIGIBILITY_COLLECTION).doc(uid).set({
    ...eligibility,
    adult: true,
    recordedAt: new Date(),
  });
}

export async function hasAdultEligibility(uid: string): Promise<boolean> {
  const snap = await db.collection(AGE_ELIGIBILITY_COLLECTION).doc(uid).get();
  return snap.exists && snap.data()?.adult === true;
}
