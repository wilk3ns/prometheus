import { describe, expect, it } from 'vitest';
import { OpsRoleError, assertOpsLoginFacts, sslOptionFor, type OpsLoginFacts } from '../src/index.js';

const good: OpsLoginFacts = {
  superuser: false,
  memberOfOpsAdmin: true,
  opsAdminInherit: false,
  memberOfAppCore: false,
  memberOfWikiWriter: false,
};

/** [T4-R2][consult-3 Q6] the ops login must hold ops_admin with INHERIT FALSE and have no route to the app roles. */
describe('assertOpsLoginFacts', () => {
  it('accepts a non-superuser with a direct INHERIT FALSE ops_admin grant', () => {
    expect(() => assertOpsLoginFacts('ops_x', good)).not.toThrow();
  });
  it.each<[string, Partial<OpsLoginFacts>]>([
    ['superuser', { superuser: true }],
    ['not a member', { memberOfOpsAdmin: false }],
    ['member only through another role (no direct grant)', { opsAdminInherit: undefined }],
    ['INHERIT TRUE', { opsAdminInherit: true }],
    ['member of app_core', { memberOfAppCore: true }],
    ['member of wiki_writer', { memberOfWikiWriter: true }],
  ])('refuses %s (failing control)', (_name, over) => {
    expect(() => assertOpsLoginFacts('ops_x', { ...good, ...over })).toThrow(OpsRoleError);
  });
});

/** [docs/06] encryption in transit: a requested sslmode must reach the pool as a `pg` TLS option. */
describe('sslOptionFor', () => {
  it('maps libpq sslmodes to the pg ssl option', () => {
    expect(sslOptionFor('disable')).toBe(false);
    expect(sslOptionFor(undefined)).toBe(false);
    expect(sslOptionFor('require')).toEqual({ rejectUnauthorized: false });
    expect(sslOptionFor('verify-full')).toEqual({ rejectUnauthorized: true });
  });
});
