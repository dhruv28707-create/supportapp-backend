import { describe, expect, it, beforeEach } from 'vitest';
import request from 'supertest';
import { assessDateOfBirth } from '../src/services/ageEligibilityService';
import { authHeader, mockDb, primeAuth, resetAll } from './setup';

const { createApp } = await import('../src/app');
const app = createApp();

beforeEach(resetAll);

describe('adult eligibility', () => {
  it('uses the exact birthday, not only the birth year', () => {
    expect(assessDateOfBirth('2008-12-15', new Date('2026-12-15T00:00:00Z')).age).toBe(18);
    expect(() => assessDateOfBirth('2008-12-16', new Date('2026-12-15T00:00:00Z'))).toThrow();
  });

  it('records an adult age against the authenticated uid and gates chat', async () => {
    primeAuth('adult-uid');
    mockDb.delete('accountEligibility/adult-uid');
    const before = await request(app).post('/api/chat').set(authHeader()).send({ message: 'hello' });
    expect(before.status).toBe(403);

    const saved = await request(app)
      .post('/api/user/age')
      .set(authHeader())
      .send({ dateOfBirth: '1990-01-02' });
    expect(saved.status).toBe(201);
    expect(mockDb.get('accountEligibility/adult-uid')).toMatchObject({ adult: true, age: 36 });
  });

  it('refuses an under-18 date of birth without retaining it', async () => {
    primeAuth('child-uid');
    mockDb.delete('accountEligibility/child-uid');
    const res = await request(app)
      .post('/api/user/age')
      .set(authHeader())
      .send({ dateOfBirth: '2010-01-01' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('underage');
    expect(mockDb.get('accountEligibility/child-uid')).toBeUndefined();
  });
});
