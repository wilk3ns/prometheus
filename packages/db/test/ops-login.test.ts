import { describe, expect, it } from 'vitest';
import {
  OpsRoleError,
  assertOpsAdminSealed,
  assertOpsApiLoginFacts,
  assertOpsLoginFacts,
  sslOptionFor,
  type OpsApiLoginFacts,
  type OpsLoginFacts,
} from '../src/index.js';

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

const approver: OpsApiLoginFacts = {
  superuser: false,
  memberOfWikiWriter: false,
  memberOfAppCore: false,
  inheritsOpsApi: true,
  canSetAppCore: false,
  canSetOpsApi: false,
  opsAdmin: undefined,
  writableTables: [],
  readableSecretTables: [],
};
const withOpsAdmin: OpsApiLoginFacts = { ...approver, opsAdmin: { inherit: false, set: true } };

/**
 * [T6-M-A3][M-A3a-5][M-C2a][architect M-C1 C1 section 3][ADR-S-T8-12] the ops-api login holds NO ops_admin in any shape (its privileged calls are api_* wrappers) and, since 0034, NO app_core,
 * no UPDATE / DELETE on money, vault, identity or wiki rows and no read of student sessions, one-time codes or OIDC nonces: each is `OPS_API_OVERPRIVILEGED`.
 */
describe('the ops-api login facts', () => {
  it('accepts a login without ops_admin and refuses ANY membership of it (failing controls: SET-only, INHERIT)', () => {
    expect(() => assertOpsApiLoginFacts('ops_api_x', approver)).not.toThrow();
    expect(() => assertOpsApiLoginFacts('ops_api_x', withOpsAdmin)).toThrow(OpsRoleError);
    expect(() =>
      assertOpsApiLoginFacts('ops_api_x', { ...approver, opsAdmin: { inherit: true, set: true } }),
    ).toThrow(OpsRoleError);
  });
  it.each<[string, Partial<OpsApiLoginFacts>]>([
    ['superuser', { superuser: true }],
    ['wiki_writer member', { memberOfWikiWriter: true }],
    ['not inheriting ops_api', { inheritsOpsApi: false }],
    ['able to SET ROLE ops_api', { canSetOpsApi: true }],
    ['able to SET ROLE app_core', { canSetAppCore: true }],
  ])('refuses %s', (_n, over) => {
    expect(() => assertOpsApiLoginFacts('x', { ...approver, ...over })).toThrow(OpsRoleError);
  });
  it.each<[string, Partial<OpsApiLoginFacts>]>([
    ['holding app_core (the T7 inheritance)', { memberOfAppCore: true }],
    ['an UPDATE or DELETE on a money table', { writableTables: ['commerce.order'] }],
    [
      'an UPDATE or DELETE on a vault, identity or wiki table',
      { writableTables: ['vault.document', 'identity.applicant'] },
    ],
    ['a SELECT on a student session table', { readableSecretTables: ['identity.auth_session'] }],
  ])('refuses %s with OPS_API_OVERPRIVILEGED (failing control)', (_n, over) => {
    expect(() => assertOpsApiLoginFacts('x', { ...approver, ...over })).toThrow(/OPS_API_OVERPRIVILEGED/);
  });
});

/** [T6-M-A3][M-A3a-5] production boot: ops_admin has no member except superusers and the migrator role (SET-only members included). */
describe('assertOpsAdminSealed', () => {
  it('accepts superusers and migrator only', () => {
    expect(() =>
      assertOpsAdminSealed([
        { name: 'postgres', superuser: true },
        { name: 'migrator', superuser: false },
      ]),
    ).not.toThrow();
    expect(() => assertOpsAdminSealed([])).not.toThrow();
  });
  it('refuses any other member and names it (failing control: a SET-only dev login)', () => {
    expect(() => assertOpsAdminSealed([{ name: 'ops_api_server', superuser: false }])).toThrow(
      /ops_api_server/,
    );
    expect(() =>
      assertOpsAdminSealed([
        { name: 'migrator', superuser: false },
        { name: 'core_reader', superuser: false },
      ]),
    ).toThrow(OpsRoleError);
  });
});
