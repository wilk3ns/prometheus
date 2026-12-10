import { randomUUID } from 'node:crypto';
import { sha256Hex } from '@prometheus/kernel';
import { describe, expect, it } from 'vitest';
import { ADMIN_ROLES, StepUpEnvelope, StepUpOptionsRequest } from '@prometheus/contracts';
import { OPS_KEY_PREFIX, isStaffMessageKey, staffMessageKey } from '../src/modules/msg/index.js';
import {
  ADMIN_ROUTES,
  AuditPiiError,
  auditState,
  cleanAudit,
  type AuditState,
  challengeSha256,
  mayCall,
  payloadSha256,
  stepUpActions,
  tableViolations,
  type AdminRouteDef,
} from '../src/modules/admin/index.js';
import { parseOpsAdminArgs, OpsAdminUsageError } from '../src/cli/ops-admin-args.js';

/** [T6-M-C1][ENG-T6 section 6 item 1, G8][guardrails: 5-tier RBAC, append-only zero-PII admin audit, WebAuthn step-up] the pure parts of the admin plane. */
describe('[T6-M-C1] the canonical permission table', () => {
  it('is structurally valid (a violation here fails the boot too)', () => {
    expect(tableViolations(ADMIN_ROUTES)).toEqual([]);
  });

  const bad = (over: Partial<AdminRouteDef> & { id: string }): AdminRouteDef => ({
    method: 'POST',
    path: '/api/v1/admin/x',
    access: 'SESSION',
    roles: ['SUPER_ADMIN'],
    mutation: true,
    ...over,
  });
  it.each<[string, readonly AdminRouteDef[], RegExp]>([
    ['a duplicate id', [bad({ id: 'A' }), bad({ id: 'A', path: '/api/v1/admin/y' })], /duplicate id/],
    ['a duplicate route', [bad({ id: 'A' }), bad({ id: 'B' })], /duplicate route/],
    ['a path outside the admin prefix', [bad({ id: 'A', path: '/api/v1/other' })], /outside/],
    ['a session route with no role', [bad({ id: 'A', roles: [] })], /names no role/],
    [
      'a public route that names roles',
      [bad({ id: 'A', access: 'PUBLIC', mutation: false })],
      /public route names roles/,
    ],
    [
      'a step-up on a read',
      [
        bad({
          id: 'A',
          method: 'GET',
          mutation: false,
          stepUp: { actionType: 'ACT', targetField: 'a', targetParam: 'a' },
        }),
      ],
      /step-up route is a mutation/,
    ],
    ['a mutating GET', [bad({ id: 'A', method: 'GET' })], /GET is never a mutation/],
    ['an unaudited POST', [bad({ id: 'A', mutation: false })], /non-GET session route/],
  ])('refuses %s', (_name, table, pattern) => {
    expect(tableViolations(table).join(';')).toMatch(pattern);
  });

  it('names the five roles of the vault and no others', () => {
    expect([...ADMIN_ROLES]).toEqual([
      'SUPER_ADMIN',
      'OPS_MANAGER',
      'WIKI_EDITOR',
      'STUDENT_SUPPORT',
      'FINANCE_ANALYST',
    ]);
    for (const def of ADMIN_ROUTES) for (const r of def.roles) expect(ADMIN_ROLES).toContain(r);
  });

  it('human takeover is a step-up action for the three roles that sit with a student; the others are not offered it', () => {
    const roles = stepUpActions().get('HUMAN_TAKEOVER');
    expect([...(roles ?? [])].sort()).toEqual(['OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN']);
    const takeover = ADMIN_ROUTES.find((r) => r.id === 'APPLICANT_TAKEOVER');
    for (const role of ADMIN_ROLES)
      expect(mayCall(takeover as AdminRouteDef, role)).toBe(roles?.has(role) === true);
  });

  it('every mutation of the table is audited (the structural rule the action runner relies on)', () => {
    for (const def of ADMIN_ROUTES)
      if (def.method !== 'GET' && def.access === 'SESSION')
        expect(def.mutation || def.id.endsWith('_OPTIONS')).toBe(true);
  });
});

describe('[T6-M-C1] step-up hashes', () => {
  it('the payload hash is over canonical JSON: key order and whitespace do not matter, a value does', () => {
    expect(payloadSha256({ b: 1, a: [1, 2], c: { y: 1, x: 2 } })).toBe(
      payloadSha256({ c: { x: 2, y: 1 }, a: [1, 2], b: 1 }),
    );
    expect(payloadSha256({ a: 1 })).not.toBe(payloadSha256({ a: 2 }));
    expect(payloadSha256({ a: '1' })).not.toBe(payloadSha256({ a: 1 }));
    expect(payloadSha256({})).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a challenge is stored by the hash of its BYTES (base64url text of the same bytes hashes alike)', () => {
    const bytes = Buffer.from('0123456789abcdef0123456789abcdef');
    expect(challengeSha256(bytes.toString('base64url'))).toBe(challengeSha256(bytes.toString('base64url')));
    expect(challengeSha256(bytes.toString('base64url'))).toMatch(/^[0-9a-f]{64}$/);
  });
});

/** A state that bypasses `auditState` on purpose: the run-time check must refuse what the compile-time check would. */
const unchecked = (state: Readonly<Record<string, string | number | boolean | null>>): AuditState =>
  state as unknown as AuditState;

describe('[T6-M-C1] the audit draft is clean or it is not written', () => {
  const base = {
    action: 'HUMAN_TAKEOVER_STARTED',
    targetType: 'APPLICANT_THREAD',
    targetId: randomUUID(),
    reason: 'student asked for a person',
  };

  it('keeps flat enum state, scrubs the free-text reason, and accepts every UUID as an id (an id is never read as a phone or a FIN)', () => {
    for (let i = 0; i < 200; i += 1) {
      const id = randomUUID();
      expect(() =>
        cleanAudit({ ...base, targetId: id, after: auditState({ thread_id: randomUUID() }) }),
      ).not.toThrow();
    }
    const clean = cleanAudit({
      ...base,
      before: auditState({ human_takeover_active: false }),
      after: auditState({ human_takeover_active: true, reason_code: 'STUDENT_REQUEST', retry_count: 3 }),
    });
    expect(clean.before).toEqual({ human_takeover_active: false });
    expect(clean.reason).toBe('student asked for a person');
    const scrubbed = cleanAudit({ ...base, reason: 'mail john@example.com about 4111 1111 1111 1111' });
    expect(scrubbed.reason).toBe('mail [EMAIL] about [CARD]');
  });

  it.each<[string, Parameters<typeof cleanAudit>[0]]>([
    ['an e-mail in an after value', { ...base, after: unchecked({ who: 'john@example.com' }) }],
    ['an IBAN in a before value', { ...base, before: unchecked({ iban: 'AZ21NABZ00000000137010001944' }) }],
    ['a card number in the target id', { ...base, targetId: '4111 1111 1111 1111' }],
    ['a non-enum key', { ...base, after: unchecked({ 'Full Name': 'x' }) }],
    [
      'too many keys',
      { ...base, after: unchecked(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, i]))) },
    ],
    ['a non-code action', { ...base, action: 'lower case' }],
    ['a reason that is nothing', { ...base, reason: '  ' }],
    ['an over-long value', { ...base, after: unchecked({ v_code: 'X'.repeat(65) }) }],
    ['a non-UUID target id', { ...base, targetId: 'not-a-uuid' }],
    ['a 64-hex target id', { ...base, targetId: 'a'.repeat(64) }],
  ])('refuses %s (AuditPiiError aborts the mutation)', (_name, draft) => {
    expect(() => cleanAudit(draft)).toThrow(AuditPiiError);
  });
});

/**
 * [T6 M-C1 cycle 2][reviewer M-2][guardrails: G8 append-only zero-PII admin_audit_log] the audit state is an allowlist typed by key: hex is accepted
 * only in a `*_sha256` key, a number only in a bounded-integer key, a UUID only in `*_id`; everything else is refused.
 */
describe('[T6-M-C1][M-2] the audit state is typed by key', () => {
  const base = {
    action: 'HUMAN_TAKEOVER_STARTED',
    targetType: 'APPLICANT_THREAD',
    targetId: randomUUID(),
    reason: 'student asked for a person',
  };
  const hexOfEmail = Buffer.from('kamran.qurbanli@gmail.com').toString('hex').padEnd(64, '0');

  it('accepts one value of every allowed type', () => {
    const after = auditState({
      thread_id: randomUUID(),
      payload_sha256: sha256Hex('payload'),
      ended_at: '2026-12-10T10:00:00.000Z',
      reason_code: 'STUDENT_REQUEST',
      item_count: 7,
      human_takeover_active: true,
      previous_status: null,
    });
    expect(cleanAudit({ ...base, after }).after).toEqual(after);
  });

  it.each<[string, Record<string, string | number | boolean | null>]>([
    ['a 64-hex encoded e-mail in a non-digest key', { note: hexOfEmail }],
    ['the same hex in an enum key', { reason_code: hexOfEmail }],
    ['a numeric card number in a non-numeric key', { n: 4111111111111111 }],
    ['a numeric card number in a count key', { item_count: 4111111111111111 }],
    ['a negative count', { item_count: -1 }],
    ['a fractional count', { item_count: 1.5 }],
    ['a digest of the wrong length', { payload_sha256: 'a'.repeat(63) }],
    ['a UUID in a non-id key', { note: randomUUID() }],
    ['free text in an id key', { thread_id: 'john@example.com' }],
    ['free text in an enum key', { reason_code: 'john@example.com' }],
    ['a lower-case token in an enum key', { reason_code: 'student_request' }],
    ['an AZE passport as an enum token', { reason_code: 'AZE12345678' }],
    ['an IBAN as an enum token', { reason_code: 'AZ21NABZ00000000137010001944' }],
    ['a timestamp with free text', { ended_at: '2026-12-10 john' }],
    ['an unknown key with a string', { who: 'STUDENT' }],
    ['an unknown key with a number', { amount: 5 }],
  ])('refuses %s', (_name, raw) => {
    const after = unchecked(raw);
    expect(() => cleanAudit({ ...base, after })).toThrow(AuditPiiError);
    expect(() => cleanAudit({ ...base, before: after })).toThrow(AuditPiiError);
  });

  /** [T6-M-C2a][R-2] the same two rules at compile time: `tsc` is the proof, `@ts-expect-error` fails the build if a line stops being an error. */
  it('R-2: a *_sha256 value must come from sha256Hex(...) and a *_code value from the AuditCode union (compile time)', () => {
    // @ts-expect-error a plain 64-hex string is not a Sha256Hex
    auditState({ payload_sha256: 'a'.repeat(64) });
    // @ts-expect-error a hex-encoded e-mail is a string, not a digest
    auditState({ payload_sha256: hexOfEmail });
    // @ts-expect-error a long upper-case token is not a member of the AuditCode union
    auditState({ reason_code: 'AZE12345678' });
    expect(auditState({ payload_sha256: sha256Hex('x'), reason_code: 'STUDENT_REQUEST' })).toBeDefined();
  });
});

describe('[T6-M-C1][architect M-B1 carry] the `ops:` staff message key namespace', () => {
  it('a staff key is built only from a request UUID, in its own prefix; the student-side builders cannot produce it', () => {
    const id = randomUUID();
    expect(staffMessageKey(id)).toBe(`ops:${id}`);
    expect(isStaffMessageKey(staffMessageKey(id))).toBe(true);
    expect(() => staffMessageKey('ops:evil')).toThrow(RangeError);
    expect(() => staffMessageKey('1; DROP')).toThrow(RangeError);
    for (const studentKey of [
      `web:in:${id}:${id}`,
      'tg:in:12345',
      `out:web:in:${id}:${id}`,
      'ops-not-a-prefix',
    ])
      expect(isStaffMessageKey(studentKey)).toBe(false);
    expect(OPS_KEY_PREFIX).toBe('ops:');
  });
});

describe('[T6-M-C1] ops:admin command line', () => {
  it('parses the five commands and refuses everything else with the usage text', () => {
    expect(
      parseOpsAdminArgs(['create', '--email', 'a@b.eu', '--name', 'A B', '--role', 'OPS_MANAGER']),
    ).toEqual({
      action: 'CREATE',
      email: 'a@b.eu',
      name: 'A B',
      role: 'OPS_MANAGER',
    });
    expect(parseOpsAdminArgs(['enroll-start', '--email', 'a@b.eu', '--out', 's.json']).action).toBe(
      'ENROLL_START',
    );
    expect(parseOpsAdminArgs(['enroll-finish', '--state', 's.json', '--response', 'r.json']).action).toBe(
      'ENROLL_FINISH',
    );
    expect(parseOpsAdminArgs(['suspend', '--email', 'a@b.eu']).action).toBe('SUSPEND');
    expect(parseOpsAdminArgs(['revoke-credential', '--credential-id', 'A'.repeat(43)]).action).toBe(
      'REVOKE_CREDENTIAL',
    );
    for (const bad of [
      [],
      ['create'],
      ['nope'],
      ['suspend'],
      ['suspend', '--email', 'a@b.eu', 'extra'],
      ['revoke-credential', '--credential-id', 'x y'],
      ['--bogus'],
    ])
      expect(() => parseOpsAdminArgs(bad)).toThrow(OpsAdminUsageError);
  });
});

/** [T6 M-C1 cycle 2][reviewer N-c] a nested payload is bounded at the wire, BEFORE canonical_json hashes it. */
describe('[T6-M-C1][N-c] step-up payloads are bounded in depth and size', () => {
  const nest = (depth: number): Record<string, unknown> =>
    Array.from({ length: depth }).reduce<Record<string, unknown>>((inner) => ({ a: inner }), {});
  const request = (payload: unknown) => ({ action_type: 'HUMAN_TAKEOVER', payload });

  it('accepts a shallow payload and refuses a 5 000-level nesting and a 64 KB nested-array payload', () => {
    expect(
      StepUpOptionsRequest.safeParse(request({ applicant_id: randomUUID(), active: true })).success,
    ).toBe(true);
    expect(StepUpOptionsRequest.safeParse(request(nest(5_000))).success).toBe(false);
    expect(StepUpOptionsRequest.safeParse(request(nest(9))).success).toBe(false);
    expect(
      StepUpOptionsRequest.safeParse(request({ list: Array.from({ length: 201 }, () => 1) })).success,
    ).toBe(false);
    const arrays = JSON.parse(`${'['.repeat(30_000)}${']'.repeat(30_000)}`) as unknown;
    expect(StepUpEnvelope.safeParse({ payload: { x: arrays }, assertion: {} }).success).toBe(false);
  });

  it('payloadSha256 itself throws a typed error on a pathological nesting (never a RangeError)', () => {
    expect(() => payloadSha256(nest(200_000))).toThrow(/nesting deeper/);
  });
});
