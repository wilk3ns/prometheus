import { describe, expect, it } from 'vitest';
import { ADMIN_ROLES, STEP_UP_ACTIONS, WIKI_WRITER_CEILING, type AdminRole } from '@prometheus/contracts';
import {
  CAPABILITY_CATALOGUE,
  PENDING_STEP_UP_CAPABILITIES,
  ROUTE_CAPABILITIES,
  canonRoles,
  capabilityByKey,
  catalogueDrift,
  defaultCapabilitiesOf,
  permissionChangeViolations,
  selfApproval,
  type CapabilityRow,
} from '../src/modules/admin/index.js';

/**
 * [T6 M-C2a][architect RBAC-CONFIGURABLE revision 2 sections R and 4][guardrails: docs/08 5-tier RBAC matrix, founder locks L1-L9] the pure half of the
 * founder-adjustable permission table: the catalogue (58 capabilities with the docs/08 seed and the ceilings), the locks as data, the preflight of an edit
 * and the self-approval rule of a staff manual refund (docs/08 L57).
 */
const rowsOf = (): CapabilityRow[] =>
  CAPABILITY_CATALOGUE.map((c) => ({
    capability: c.key,
    kind: c.kind,
    defaultRoles: [...c.defaultRoles],
    ceiling: [...c.ceiling],
  }));

describe('[T6-M-C2a][RBAC] the capability catalogue', () => {
  it('has 58 capabilities: 33 step-up actions and 25 route groups (T7 M-0.2 added EXPERIMENT_WORK and CHANNEL_SPEND_WORK, T7 M-P the price lists, T8 P10 the price campaigns), unique, sorted by key', () => {
    expect(CAPABILITY_CATALOGUE).toHaveLength(58);
    expect(CAPABILITY_CATALOGUE.filter((c) => c.kind === 'STEP_UP_ACTION')).toHaveLength(33);
    expect(CAPABILITY_CATALOGUE.filter((c) => c.kind === 'ROUTE')).toHaveLength(25);
    expect(ROUTE_CAPABILITIES).toHaveLength(25);
    const keys = CAPABILITY_CATALOGUE.map((c) => c.key);
    expect(new Set(keys).size).toBe(58);
    expect(keys).toEqual([...keys].sort());
  });

  it('every entry is canonical, keeps SUPER_ADMIN (L4) and starts inside its ceiling; no entry is the raw export (L1)', () => {
    for (const c of CAPABILITY_CATALOGUE) {
      expect(c.key, c.key).toMatch(/^[A-Z][A-Z0-9_]{2,63}$/);
      expect(c.key).not.toBe('EXPORT_RAW');
      expect([...c.defaultRoles], c.key).toEqual([...canonRoles(c.defaultRoles)]);
      expect([...c.ceiling], c.key).toEqual([...canonRoles(c.ceiling)]);
      expect(c.defaultRoles, c.key).toContain('SUPER_ADMIN');
      expect(c.ceiling, c.key).toContain('SUPER_ADMIN');
      for (const r of c.defaultRoles) expect(c.ceiling, `${c.key} ${r}`).toContain(r);
    }
  });

  it('[L3] break-glass and the Art. 9 document read are SUPER_ADMIN + OPS_MANAGER at most; [L6] the permission table is SUPER_ADMIN only; [L8] the full Looking Glass reads are S+O at most; [L9] the allow-list is SUPER_ADMIN only', () => {
    const ceilingOf = (k: string): readonly AdminRole[] => capabilityByKey(k)?.ceiling ?? [];
    for (const k of [
      'BREAK_GLASS_APPLICANT_PII',
      'BREAK_GLASS_DOCUMENT',
      'DOCUMENT_BREAK_GLASS_READ',
      'LG_FULL_READ',
    ])
      expect([...ceilingOf(k)], k).toEqual(['OPS_MANAGER', 'SUPER_ADMIN']);
    for (const k of ['ROLE_PERMISSION_SET', 'ROLE_PERMISSIONS_RESET', 'WIKI_ALLOWLIST_UPSERT'])
      expect([...ceilingOf(k)], k).toEqual(['SUPER_ADMIN']);
  });

  it('[L7] the Wiki actions are ceilinged at the three roles the receipt admits, and so are the five that STEP_UP_ACTIONS defines (the curator hard-codes the same set)', () => {
    expect([...WIKI_WRITER_CEILING]).toEqual(['OPS_MANAGER', 'SUPER_ADMIN', 'WIKI_EDITOR']);
    const wiki = CAPABILITY_CATALOGUE.filter((c) => c.key.startsWith('WIKI_') && c.kind === 'STEP_UP_ACTION');
    expect(wiki).toHaveLength(9);
    for (const c of wiki) {
      expect(c.locks, c.key).toContain('L7');
      for (const r of c.ceiling) expect(WIKI_WRITER_CEILING as readonly string[], c.key).toContain(r);
    }
    for (const name of [
      'WIKI_HUMAN_EDIT',
      'WIKI_UNQUARANTINE',
      'WIKI_SCHEMA_DECISION',
      'WIKI_DISPLAY_NAMES_EDIT',
      'WIKI_MANUAL_QUARANTINE',
    ] as const)
      expect([...STEP_UP_ACTIONS[name].ceiling]).toEqual([...WIKI_WRITER_CEILING]);
  });

  it('every action STEP_UP_ACTIONS defines is in the catalogue with the SAME roles and ceiling (one definition), and none of them is also listed as pending (M-C2b moves a name out of the pending list when it defines it)', () => {
    for (const [name, def] of Object.entries(STEP_UP_ACTIONS)) {
      const c = capabilityByKey(name);
      expect(c?.kind, name).toBe('STEP_UP_ACTION');
      expect([...(c?.defaultRoles ?? [])], name).toEqual([...canonRoles(def.defaultRoles)]);
      expect([...(c?.ceiling ?? [])], name).toEqual([...canonRoles(def.ceiling)]);
      expect(
        PENDING_STEP_UP_CAPABILITIES.some((p) => p.key === name),
        name,
      ).toBe(false);
    }
  });

  it('the docs/08 seed: FINANCE_ANALYST is read-only for refunds, STUDENT_SUPPORT may request but not approve, only SUPER_ADMIN holds the permission table, WIKI_EDITOR holds the Wiki work and no refund or break-glass', () => {
    const holds = (role: AdminRole, k: string): boolean => defaultCapabilitiesOf(role).has(k);
    expect(holds('FINANCE_ANALYST', 'REFUND_LEDGER_READ')).toBe(true);
    expect(holds('FINANCE_ANALYST', 'REFUND_APPROVE')).toBe(false);
    expect(holds('FINANCE_ANALYST', 'SETTLEMENT_RESOLVE')).toBe(false);
    expect(holds('STUDENT_SUPPORT', 'MANUAL_REFUND_REQUEST')).toBe(true);
    expect(holds('STUDENT_SUPPORT', 'REFUND_APPROVE')).toBe(false);
    for (const role of ADMIN_ROLES.filter((r) => r !== 'SUPER_ADMIN'))
      for (const k of [
        'ROLE_PERMISSION_SET',
        'ROLE_PERMISSIONS_RESET',
        'ROLE_PERMISSIONS_READ',
        'WIKI_ALLOWLIST_UPSERT',
        'FLAG_SET',
        'BREAKER_CLEAR',
      ])
        expect(holds(role, k), `${role} ${k}`).toBe(false);
    expect(holds('WIKI_EDITOR', 'WIKI_HUMAN_EDIT')).toBe(true);
    expect(holds('WIKI_EDITOR', 'WIKI_CRAWL_TARGET_UPSERT')).toBe(true);
    expect(holds('WIKI_EDITOR', 'WIKI_CRAWL_TRIGGER')).toBe(false);
    expect(holds('WIKI_EDITOR', 'REFUND_APPROVE')).toBe(false);
    expect(holds('OPS_MANAGER', 'CRAWLER_PAUSE_SET')).toBe(true);
    expect(holds('OPS_MANAGER', 'FLAG_SET')).toBe(false);
    for (const role of ADMIN_ROLES) expect(holds(role, 'LG_AGGREGATE_READ')).toBe(true);
  });
});

describe('[T6-M-C2a][RBAC] the preflight of a founder edit (the database enforces the same: chk_rp_* and the definers)', () => {
  const entry = (k: string) => {
    const c = capabilityByKey(k);
    if (c === undefined) throw new Error(`no ${k}`);
    return c;
  };
  it('a legal edit breaks nothing; removing SUPER_ADMIN breaks L4; a role outside the ceiling breaks the locks that narrow it', () => {
    expect(
      permissionChangeViolations(entry('REFUND_APPROVE'), ['FINANCE_ANALYST', 'OPS_MANAGER', 'SUPER_ADMIN']),
    ).toEqual([]);
    expect(permissionChangeViolations(entry('REFUND_APPROVE'), ['OPS_MANAGER'])).toEqual(['L4']);
    expect(
      permissionChangeViolations(entry('BREAK_GLASS_DOCUMENT'), [
        'OPS_MANAGER',
        'STUDENT_SUPPORT',
        'SUPER_ADMIN',
      ]),
    ).toEqual(['L3']);
    expect(
      permissionChangeViolations(entry('WIKI_ALLOWLIST_UPSERT'), ['OPS_MANAGER', 'SUPER_ADMIN']),
    ).toEqual(['L7', 'L9']);
    expect(permissionChangeViolations(entry('ROLE_PERMISSION_SET'), ['OPS_MANAGER', 'SUPER_ADMIN'])).toEqual([
      'L6',
    ]);
    expect(permissionChangeViolations(entry('LG_FULL_READ'), ['FINANCE_ANALYST', 'SUPER_ADMIN'])).toEqual([
      'L8',
    ]);
    expect(permissionChangeViolations(entry('WIKI_HUMAN_EDIT'), ['STUDENT_SUPPORT', 'SUPER_ADMIN'])).toEqual([
      'L7',
    ]);
  });
  it('EVERY capability: SUPER_ADMIN alone is always legal; every ADMIN role set that leaves the ceiling or drops S names at least one lock', () => {
    for (const c of CAPABILITY_CATALOGUE) {
      expect(permissionChangeViolations(c, ['SUPER_ADMIN']), c.key).toEqual([]);
      for (const outside of ADMIN_ROLES.filter((r) => !c.ceiling.includes(r)))
        expect(
          permissionChangeViolations(c, ['SUPER_ADMIN', outside]).length,
          `${c.key} + ${outside}`,
        ).toBeGreaterThan(0);
      expect(
        permissionChangeViolations(
          c,
          c.ceiling.filter((r) => r !== 'SUPER_ADMIN'),
        ),
        c.key,
      ).toContain('L4');
    }
  });
});

describe('[T6-M-C2a][RBAC][docs/08 L57] a staff manual refund: who may approve their own request', () => {
  const base = {
    role: 'OPS_MANAGER',
    holdsRefundApprove: true,
    amountCents: 10_000,
    personalCapCents: 10_000 as number | null,
    priorSelfApprovedCents: 0,
  };
  it('a role decides itself only with the capability and within LEAST(personal cap, role ceiling); over the cap and no capability are different answers', () => {
    expect(selfApproval(base)).toBe('SELF');
    expect(selfApproval({ ...base, amountCents: 10_001 })).toBe('CAP_EXCEEDED');
    expect(selfApproval({ ...base, holdsRefundApprove: false })).toBe('ROLE_REQUEST_ONLY');
    expect(selfApproval({ ...base, holdsRefundApprove: false, amountCents: 1 })).toBe('ROLE_REQUEST_ONLY');
    expect(selfApproval({ ...base, personalCapCents: 0, amountCents: 1 })).toBe('CAP_EXCEEDED');
    expect(selfApproval({ ...base, personalCapCents: null, amountCents: 1 })).toBe('CAP_EXCEEDED');
  });
});

describe('[T6-M-C2a][RBAC] the boot check: the database seed must be the code catalogue', () => {
  it('the catalogue as the database would return it has no drift', () => {
    expect(catalogueDrift(rowsOf())).toEqual([]);
  });
  it('a missing, an extra, a differing-kind, a differing-default and a differing-ceiling row each name the capability', () => {
    const rows = rowsOf();
    const drifted = rows
      .filter((r) => r.capability !== 'INBOX_READ')
      .map((r) => {
        if (r.capability === 'INBOX_WORK') return { ...r, kind: 'STEP_UP_ACTION' };
        if (r.capability === 'LG_LOOP_WORK') return { ...r, defaultRoles: ['SUPER_ADMIN'] };
        if (r.capability === 'TELEMETRY_READ') return { ...r, ceiling: ['SUPER_ADMIN'] };
        return r;
      })
      .concat({
        capability: 'NEW_CAPABILITY',
        kind: 'ROUTE',
        defaultRoles: ['SUPER_ADMIN'],
        ceiling: ['SUPER_ADMIN'],
      });
    const text = catalogueDrift(drifted).join('\n');
    for (const k of [
      'INBOX_READ: missing',
      'INBOX_WORK: kind',
      'LG_LOOP_WORK: default_roles differ',
      'TELEMETRY_READ: ceiling differs',
      'NEW_CAPABILITY: not in the catalogue',
    ])
      expect(text).toContain(k);
  });
});
