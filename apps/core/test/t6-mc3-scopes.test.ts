import { describe, expect, it } from 'vitest';
import { ADMIN_ROLES } from '@prometheus/contracts';
import {
  AUDIT_LOG_BY_ROLE,
  FINANCE_AUDIT_ACTIONS,
  TELEMETRY_BY_ROLE,
  projectBreakers,
  projectTelemetry,
  publicStatusOfSubsystem,
} from '../src/modules/admin/domain/scopes.js';

/**
 * [T6-M-C3][H-1][docs/08 section 2 RBAC table; RBAC-MATRIX 2c AUDIT_LOG_BY_ROLE / TELEMETRY_BY_ROLE] the scope maps are total over the five roles and the projections drop what a role
 * must not read; the failing control of each is the FULL scope, which carries it.
 */
const board = {
  breakers: [
    {
      breakerId: 'CB-04',
      state: 'YELLOW' as const,
      metrics: { n: 2 },
      lastEvaluatedAt: 't',
      trippedAt: null,
      clearedAt: null,
    },
    {
      breakerId: 'CB-05',
      state: 'RED' as const,
      metrics: { az_retained_gross_usd: 9 },
      lastEvaluatedAt: 't',
      trippedAt: 't',
      clearedAt: null,
    },
  ],
  flags: [{ flagKey: 'scale_pause', enabled: true, source: 'CB-05' }],
};
const telemetry = {
  subsystems: [
    { subsystem: 'WIKI_BASELINE', calls: 4, costUsd: 1.5, outcomes: { OK: 4 } },
    { subsystem: 'VOICE', calls: 10, costUsd: 9, outcomes: { OK: 4, ERROR: 6 } },
  ],
  dailyCostUsd: [{ day: '2026-12-01', costUsd: 10.5 }],
};

describe('[T6-M-C3][H-1] the scope maps', () => {
  it('are total over the five roles; Finance reads the five money actions, S and O all, W and SS none', () => {
    for (const map of [AUDIT_LOG_BY_ROLE, TELEMETRY_BY_ROLE])
      expect(Object.keys(map).sort()).toEqual([...ADMIN_ROLES].sort());
    expect(AUDIT_LOG_BY_ROLE.FINANCE_ANALYST).toEqual(FINANCE_AUDIT_ACTIONS);
    expect(FINANCE_AUDIT_ACTIONS).not.toContain('BREAK_GLASS_APPLICANT_PII');
    expect([AUDIT_LOG_BY_ROLE.SUPER_ADMIN, AUDIT_LOG_BY_ROLE.OPS_MANAGER]).toEqual(['ALL', 'ALL']);
    expect([AUDIT_LOG_BY_ROLE.WIKI_EDITOR, AUDIT_LOG_BY_ROLE.STUDENT_SUPPORT]).toEqual([[], []]);
    expect(TELEMETRY_BY_ROLE).toEqual({
      SUPER_ADMIN: 'FULL',
      OPS_MANAGER: 'FULL',
      FINANCE_ANALYST: 'FULL',
      WIKI_EDITOR: 'WIKI_METRICS',
      STUDENT_SUPPORT: 'STATUS_ONLY',
    });
  });
});

describe('[T6-M-C3][H-1] the response projections', () => {
  it('FULL carries cost, metrics and flags (the control); WIKI_METRICS and STATUS_ONLY carry none of them', () => {
    expect(JSON.stringify(projectTelemetry('FULL', 7, telemetry))).toContain('cost_usd');
    expect(JSON.stringify(projectBreakers('FULL', board))).toContain('az_retained_gross_usd');
    const w = JSON.stringify([
      projectTelemetry('WIKI_METRICS', 7, telemetry),
      projectBreakers('WIKI_METRICS', board),
    ]);
    expect(w).toContain('WIKI_BASELINE');
    for (const needle of ['cost_usd', 'VOICE', 'CB-05', 'az_retained', 'scale_pause', 'daily'])
      expect(w, needle).not.toContain(needle);
    const s = JSON.stringify([
      projectTelemetry('STATUS_ONLY', 7, telemetry),
      projectBreakers('STATUS_ONLY', board),
    ]);
    for (const needle of ['cost_usd', 'metrics', 'calls', 'outcomes', 'scale_pause', 'az_retained'])
      expect(s, needle).not.toContain(needle);
    expect(projectBreakers('STATUS_ONLY', board)['breakers']).toEqual([
      { breaker_id: 'CB-04', status: 'DEGRADED' },
      { breaker_id: 'CB-05', status: 'DOWN' },
    ]);
  });

  it('a subsystem status is derived from its failed calls: 6 of 10 DOWN, 1 of 10 DEGRADED, none GREEN, no calls GREEN', () => {
    expect(publicStatusOfSubsystem(10, { OK: 4, ERROR: 6 })).toBe('DOWN');
    expect(publicStatusOfSubsystem(10, { OK: 9, DEADLINE: 1 })).toBe('DEGRADED');
    expect(publicStatusOfSubsystem(10, { OK: 9, ABSTAIN: 1 })).toBe('GREEN');
    expect(publicStatusOfSubsystem(0, {})).toBe('GREEN');
  });
});
