import { describe, expect, it } from 'vitest';
import {
  optionalApplicant,
  type AccessTokenPort,
  type IdentityStore,
} from '../src/modules/identity/index.js';

const TOKEN = 'a'.repeat(40);

const tokens: AccessTokenPort = {
  issue: () => Promise.reject(new Error('not used')),
  verify: (token) =>
    Promise.resolve(token === TOKEN ? { applicantId: 'app-1', sessionId: 'ses-1' } : undefined),
};

const storeWith = (live: boolean): IdentityStore =>
  ({
    findAuthState: (applicantId: string, sessionId: string) =>
      Promise.resolve(
        live ? { applicantId, sessionId, familyId: 'fam', profileCompletedAt: null } : undefined,
      ),
  }) as unknown as IdentityStore;

/** [T6-M-C1][architect M-B2 C1 L-6][guardrails: analytics consent GR-ANA] one bearer reading for optional-auth routes (the same check as `authenticate`). */
describe('[T6-M-C1][L-6] optionalApplicant', () => {
  it('a valid token with a live session names the applicant', async () => {
    expect(await optionalApplicant(tokens, storeWith(true))(`Bearer ${TOKEN}`)).toBe('app-1');
  });

  it.each([undefined, '', 'Bearer short', `Basic ${TOKEN}`, `Bearer ${'b'.repeat(40)}`])(
    'a missing, malformed or foreign header (%j) is anonymous',
    async (header) => {
      expect(await optionalApplicant(tokens, storeWith(true))(header)).toBeUndefined();
    },
  );

  it('a revoked session is anonymous', async () => {
    expect(await optionalApplicant(tokens, storeWith(false))(`Bearer ${TOKEN}`)).toBeUndefined();
  });
});
