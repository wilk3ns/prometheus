import { describe, expect, it } from 'vitest';
import {
  OpsRoleError,
  assertOpsAdminSealed,
  assertOpsApiLoginFacts,
  assertOpsLoginFacts,
  assertRefundCliLoginFacts,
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
  inheritsAppCore: true,
  inheritsOpsApi: true,
  canSetAppCore: false,
  canSetOpsApi: false,
  opsAdmin: undefined,
};
const cli: OpsApiLoginFacts = { ...approver, opsAdmin: { inherit: false, set: true } };

/** [T6-M-A3][M-A3a-5] the ADMIN API login holds NO ops_admin; only the interim refund CLI login holds it (SET only). */
describe('approver login facts: admin API vs refund CLI', () => {
  it('the admin API accepts a login without ops_admin and refuses ANY membership of it (failing control: the CLI shape)', () => {
    expect(() => assertOpsApiLoginFacts('ops_api_x', approver)).not.toThrow();
    expect(() => assertOpsApiLoginFacts('ops_api_x', cli)).toThrow(OpsRoleError);
    expect(() =>
      assertOpsApiLoginFacts('ops_api_x', { ...approver, opsAdmin: { inherit: true, set: true } }),
    ).toThrow(OpsRoleError);
  });
  it('the refund CLI requires ops_admin INHERIT FALSE, SET TRUE (failing controls: absent, inheriting, no SET)', () => {
    expect(() => assertRefundCliLoginFacts('ops_cli_x', cli)).not.toThrow();
    for (const opsAdmin of [undefined, { inherit: true, set: true }, { inherit: false, set: false }] as const)
      expect(() => assertRefundCliLoginFacts('ops_cli_x', { ...cli, opsAdmin })).toThrow(OpsRoleError);
  });
  it.each<[string, Partial<OpsApiLoginFacts>]>([
    ['superuser', { superuser: true }],
    ['wiki_writer member', { memberOfWikiWriter: true }],
    ['not inheriting app_core', { inheritsAppCore: false }],
    ['able to SET ROLE ops_api', { canSetOpsApi: true }],
  ])('both refuse %s', (_n, over) => {
    expect(() => assertOpsApiLoginFacts('x', { ...approver, ...over })).toThrow(OpsRoleError);
    expect(() => assertRefundCliLoginFacts('x', { ...cli, ...over })).toThrow(OpsRoleError);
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
    expect(() => assertOpsAdminSealed([{ name: 'ops_api_login', superuser: false }])).toThrow(
      /ops_api_login/,
    );
    expect(() =>
      assertOpsAdminSealed([
        { name: 'migrator', superuser: false },
        { name: 'core_reader', superuser: false },
      ]),
    ).toThrow(OpsRoleError);
  });
});
