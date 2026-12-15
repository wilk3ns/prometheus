import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminCleanupTx, adminSql } from '@prometheus/db/testing';
import { openOpsApiIt, type OpsApiIt } from './support/ops-api-it.js';
import { restoreRolePermissions, setRolePermission } from './support/step-up-it.js';

/**
 * [T6-M-C3][P2 item 4][ENG-T6 section 6 M2/M6 endpoints, RBAC-CONFIGURABLE rows TELEMETRY_AI / BREAKERS -> TELEMETRY_READ, PAYOUTS -> REFUND_LEDGER_READ, AUDIT_LOG -> AUDIT_LOG_READ] the four reads over
 * the REAL database as `ops_api_server`: what each returns, that none returns an address hash or a student, and the role split of the default seed.
 */
describe('[T6-M-C3][M2/M6] GET /breakers, /telemetry/ai, /payouts, /audit-log', () => {
  let it$: OpsApiIt;
  const tag = `it-mc3r-${randomUUID().slice(0, 8)}`;
  const payoutIds: string[] = [];
  const get = async (role: Parameters<OpsApiIt['admin']>[0], path: string) => {
    const token = await it$.login(await it$.admin(role));
    return it$.request('GET', path, { token });
  };

  beforeAll(async () => {
    it$ = await openOpsApiIt();
  });
  afterAll(async () => {
    adminCleanupTx([
      `DELETE FROM commerce.cac_payout WHERE id = ANY ('{${payoutIds.join(',')}}'::uuid[])`,
      `DELETE FROM econ.ai_usage_ledger WHERE idempotency_key LIKE '${tag}-%'`,
      `UPDATE econ.breaker_state SET state = 'GREEN', tripped_at = NULL, metrics_json = '{}' WHERE breaker_id IN ('CB-02', 'CB-04', 'CB-05')`,
      `DELETE FROM ops.admin_audit_log WHERE target_id LIKE '${tag}-%'`,
    ]);
    await it$?.close();
  });

  it('GET /breakers lists the six breakers (and COUNSELOR_DAILY) with state, metrics and the flags a breaker trips', async () => {
    adminCleanupTx([
      `UPDATE econ.breaker_state SET state = 'YELLOW', tripped_at = now(), metrics_json = '{"az_first_attempts_72h": 12}', last_evaluated_at = now() WHERE breaker_id = 'CB-02'`,
    ]);
    const res = await get('FINANCE_ANALYST', '/api/v1/admin/breakers');
    expect(res.status).toBe(200);
    const breakers = res.body['breakers'] as {
      breaker_id: string;
      state: string;
      metrics: Record<string, unknown>;
    }[];
    expect(breakers.map((b) => b.breaker_id)).toEqual([
      'CB-01',
      'CB-02',
      'CB-03',
      'CB-04',
      'CB-05',
      'CB-06',
      'COUNSELOR_DAILY',
    ]);
    expect(breakers.find((b) => b.breaker_id === 'CB-02')).toMatchObject({
      state: 'YELLOW',
      metrics: { az_first_attempts_72h: 12 },
    });
    const flags = res.body['flags'] as { flag_key: string }[];
    expect(flags.map((f) => f.flag_key)).toContain('scale_pause');
  });

  it('GET /telemetry/ai sums the ledger per subsystem over seven days, with the outcome counts and a daily series', async () => {
    const row = (n: number, subsystem: string, outcome: string, cost: number): string =>
      `INSERT INTO econ.ai_usage_ledger (id, idempotency_key, subsystem, route, provider, family, model_or_sku, prompt_id, prompt_version, prompt_hash, estimated_cost_usd, outcome)
        VALUES ('${randomUUID()}', '${tag}-${n}', '${subsystem}', 'r', 'elevenlabs', 'elevenlabs', 'm', 'p', '1', '${'a'.repeat(64)}', ${cost}, '${outcome}')`;
    const before = await get('OPS_MANAGER', '/api/v1/admin/telemetry/ai');
    adminCleanupTx([
      row(1, 'VOICE', 'OK', 1.5),
      row(2, 'VOICE', 'ERROR', 0.25),
      row(3, 'COUNSELOR', 'OK', 0.0123),
    ]);
    const res = await get('OPS_MANAGER', '/api/v1/admin/telemetry/ai');
    expect(res.status).toBe(200);
    expect(res.body['window_days']).toBe(7);
    type Sub = { subsystem: string; calls: number; cost_usd: number; outcomes: Record<string, number> };
    const sub = (body: Record<string, unknown>, name: string): Sub | undefined =>
      (body['subsystems'] as Sub[]).find((s) => s.subsystem === name);
    expect((sub(res.body, 'VOICE')?.calls ?? 0) - (sub(before.body, 'VOICE')?.calls ?? 0)).toBe(2);
    expect((sub(res.body, 'VOICE')?.cost_usd ?? 0) - (sub(before.body, 'VOICE')?.cost_usd ?? 0)).toBeCloseTo(
      1.75,
      5,
    );
    expect(
      (sub(res.body, 'VOICE')?.outcomes['ERROR'] ?? 0) - (sub(before.body, 'VOICE')?.outcomes['ERROR'] ?? 0),
    ).toBe(1);
    expect((res.body['daily_cost_usd'] as unknown[]).length).toBeGreaterThan(0);
  });

  it('GET /payouts lists payouts newest first for the finance roles only; STUDENT_SUPPORT and WIKI_EDITOR are 403', async () => {
    const id = randomUUID();
    payoutIds.push(id);
    adminCleanupTx([
      `INSERT INTO commerce.cac_payout (id, referee_order_id, beneficiary_kind, beneficiary_ref, amount_eur_cents) VALUES ('${id}', '${randomUUID()}', 'AMBASSADOR', '${tag}', 1500)`,
    ]);
    const ok = await get('FINANCE_ANALYST', '/api/v1/admin/payouts');
    expect(ok.status).toBe(200);
    const first = (ok.body['payouts'] as Record<string, unknown>[])[0];
    expect(first).toMatchObject({
      id,
      beneficiary_kind: 'AMBASSADOR',
      beneficiary_ref: tag,
      amount_eur_cents: 1500,
      status: 'PENDING_VEST',
    });
    expect((await get('STUDENT_SUPPORT', '/api/v1/admin/payouts')).status).toBe(403);
    expect((await get('WIKI_EDITOR', '/api/v1/admin/payouts')).status).toBe(403);
  });

  it('GET /audit-log pages backwards by id, returns no address hash, and refuses a malformed query with 400', async () => {
    const a = await it$.admin('SUPER_ADMIN');
    const token = await it$.login(a);
    await it$.login(await it$.admin('OPS_MANAGER')); // two more audit rows (logins)
    const page1 = await it$.request('GET', '/api/v1/admin/audit-log?limit=2', { token });
    expect(page1.status).toBe(200);
    const entries = page1.body['entries'] as { id: number; action: string; admin_role: string }[];
    expect(entries).toHaveLength(2);
    expect(entries[0]!.id).toBeGreaterThan(entries[1]!.id);
    expect(JSON.stringify(page1.body)).not.toContain('ip_hmac');
    expect(JSON.stringify(page1.body)).not.toMatch(/[0-9a-f]{64}.*ip/);
    const next = page1.body['next_before_id'] as number;
    expect(next).toBe(entries[1]!.id);
    const page2 = await it$.request('GET', `/api/v1/admin/audit-log?limit=2&before_id=${next}`, { token });
    expect((page2.body['entries'] as { id: number }[]).every((e) => e.id < next)).toBe(true);
    for (const bad of ['limit=0', 'limit=201', 'before_id=abc', 'limit=2&extra=1'])
      expect((await it$.request('GET', `/api/v1/admin/audit-log?${bad}`, { token })).status, bad).toBe(400);
    expect(adminSql('SELECT count(*) FROM ops.admin_audit_log')).not.toBe('0');
    expect((await get('STUDENT_SUPPORT', '/api/v1/admin/audit-log')).status).toBe(403);
  });

  it('[C-13] GET /audit-log searches by exact action, target type, admin id and time window; every filter narrows, a free-text or malformed filter is 400, the address hash is still never returned', async () => {
    const a = await it$.admin('SUPER_ADMIN');
    const token = await it$.login(a);
    const get$ = (q: string) => it$.request('GET', `/api/v1/admin/audit-log?${q}`, { token });
    const all = (await get$('limit=200')).body['entries'] as {
      action: string;
      target_type: string;
      admin_user_id: string | null;
      created_at: string;
    }[];
    expect(all.length).toBeGreaterThan(1);
    const sample = all[0]!;
    const onlyAction = (await get$(`limit=200&action=${sample.action}`)).body['entries'] as {
      action: string;
    }[];
    expect(onlyAction.length).toBeGreaterThan(0);
    expect(onlyAction.every((e) => e.action === sample.action)).toBe(true);
    const onlyType = (await get$(`limit=200&target_type=${sample.target_type}`)).body['entries'] as {
      target_type: string;
    }[];
    expect(onlyType.every((e) => e.target_type === sample.target_type)).toBe(true);
    // control: an action that never happened finds nothing; a window in the future finds nothing; a window around now finds the row
    expect(((await get$('action=NO_SUCH_ACTION_AT_ALL')).body['entries'] as unknown[]).length).toBe(0);
    expect(((await get$('from=2999-01-01T00:00:00Z')).body['entries'] as unknown[]).length).toBe(0);
    expect(
      (
        (await get$(`limit=200&from=2000-01-01T00:00:00Z&to=2999-01-01T00:00:00Z`)).body[
          'entries'
        ] as unknown[]
      ).length,
    ).toBeGreaterThan(0);
    if (sample.admin_user_id !== null) {
      const mine = (await get$(`limit=200&admin_user_id=${sample.admin_user_id}`)).body['entries'] as {
        admin_user_id: string;
      }[];
      expect(mine.every((e) => e.admin_user_id === sample.admin_user_id)).toBe(true);
    }
    for (const bad of [
      'action=lower',
      'action=A',
      'admin_user_id=nope',
      'from=yesterday',
      'q=ada@example.com',
    ])
      expect((await get$(bad)).status, bad).toBe(400);
    expect(JSON.stringify((await get$('limit=5')).body)).not.toContain('ip_hmac');
  });

  // ---- H-1: what each role sees of the audit log, the AI telemetry and the breakers (docs/08 section 2; RBAC-MATRIX 2c AUDIT_LOG_BY_ROLE / TELEMETRY_BY_ROLE) ----------------------
  const auditRow = (n: number, action: string, reason: string): string =>
    `INSERT INTO ops.admin_audit_log (event_uuid, admin_role, action, target_type, target_id, reason, ip_hmac)
      VALUES ('${randomUUID()}', 'OPS_MANAGER', '${action}', 'APPLICANT', '${tag}-${n}', '${reason}', '${'b'.repeat(64)}')`;
  const entriesOf = (
    body: Record<string, unknown>,
  ): { action: string; reason: string; target_id: string }[] =>
    (body['entries'] as { action: string; reason: string; target_id: string }[]).filter((e) =>
      e.target_id.startsWith(`${tag}-`),
    );

  /**
   * Every page of the log newest-first until this file's rows are found (or the log ends): the integration files share ONE database and write audit rows beside this one, so the 7 rows
   * can sit past the first 200 of a busy moment. A page is cheap; the bound is 40 pages.
   */
  const pagesUntilMine = async (
    role: Parameters<OpsApiIt['admin']>[0],
    wanted: number,
  ): Promise<Record<string, unknown>> => {
    const entries: unknown[] = [];
    let before: number | undefined;
    for (let page = 0; page < 40; page += 1) {
      const res = await get(
        role,
        `/api/v1/admin/audit-log?limit=200${before === undefined ? '' : `&before_id=${before}`}`,
      );
      entries.push(...(res.body['entries'] as unknown[]));
      before = (res.body['next_before_id'] as number | null) ?? undefined;
      if (before === undefined || entriesOf({ entries }).length >= wanted) return { ...res.body, entries };
    }
    return { entries };
  };
  /** Every page newest-first down to (and including) the row id `floor`: a role with a narrower scope is read over the SAME id range the full-scope control was, so a negative check cannot pass on a shorter read. */
  const pagesDownTo = async (
    role: Parameters<OpsApiIt['admin']>[0],
    floor: number,
  ): Promise<Record<string, unknown>> => {
    const entries: { id: number }[] = [];
    let before: number | undefined;
    for (let page = 0; page < 200; page += 1) {
      const res = await get(
        role,
        `/api/v1/admin/audit-log?limit=200${before === undefined ? '' : `&before_id=${before}`}`,
      );
      entries.push(...(res.body['entries'] as { id: number }[]));
      before = (res.body['next_before_id'] as number | null) ?? undefined;
      if (before === undefined || before <= floor) break;
    }
    return { entries };
  };
  const lowestId = (body: Record<string, unknown>): number =>
    Math.min(...(body['entries'] as { id: number }[]).map((e) => e.id));

  it('[ORDER] GET /audit-log is newest-first by the NUMERIC id: a log whose ids cross a digit boundary (999 -> 1000, the full-run state) still lists the highest id first (control: a text sort would put 9... first)', async () => {
    // two rows whose ids differ in digit count, far above the sequence: a lexicographic ORDER BY (the output column `id::text` shadowing the bigint) lists 9000000000 BEFORE 10000000001
    const low = 9_000_000_000;
    const high = 10_000_000_001;
    const row = (id: number): string =>
      `INSERT INTO ops.admin_audit_log (id, event_uuid, admin_role, action, target_type, target_id, reason, ip_hmac)
        VALUES (${id}, '${randomUUID()}', 'OPS_MANAGER', 'PROMO_MINT', 'APPLICANT', '${tag}-order-${id}', 'order control', '${'b'.repeat(64)}')`;
    adminCleanupTx([row(low), row(high)]);
    try {
      const res = await get('OPS_MANAGER', '/api/v1/admin/audit-log?limit=5');
      const ids = (res.body['entries'] as { id: number }[]).map((e) => e.id);
      expect(ids.slice(0, 2)).toEqual([high, low]);
      expect(ids).toEqual([...ids].sort((a, b) => b - a));
    } finally {
      adminCleanupTx([`DELETE FROM ops.admin_audit_log WHERE id IN (${low}, ${high})`]);
    }
  });

  it('[H-1] GET /audit-log: FINANCE_ANALYST reads the money actions and NOTHING else (the settlement steps are proved through the real route in t6-mc3-finance-audit-scope.it) (a break-glass row and its reason are absent), SUPER_ADMIN and OPS_MANAGER read all; a Wiki editor or Student Support who is granted the capability reads no row', async () => {
    const secret = `${tag} break glass reason`;
    adminCleanupTx([
      auditRow(1, 'BREAK_GLASS_APPLICANT_PII', secret),
      auditRow(2, 'REFUND_APPROVE', 'refund approved for the it'),
      auditRow(3, 'APPLICANT_360_VIEWED', 'viewed'),
      auditRow(4, 'MANUAL_REFUND_REQUEST', 'manual refund asked'),
      auditRow(5, 'PROMO_MINT', 'a code minted'),
      auditRow(6, 'OPS_MAIL_RESEND', 'a mail resent'),
      auditRow(7, 'HUMAN_TAKEOVER', 'a takeover'),
    ]);
    // failing control first: the roles with the full scope DO carry the rows Finance must not see; the lowest id they had to read down to is the range Finance is read over too
    let floor = Number.POSITIVE_INFINITY;
    for (const role of ['OPS_MANAGER', 'SUPER_ADMIN'] as const) {
      const all = await pagesUntilMine(role, 7);
      expect(entriesOf(all), role).toHaveLength(7);
      expect(JSON.stringify(all), role).toContain(secret);
      floor = Math.min(floor, lowestId(all));
    }
    // Finance sees the four money rows among its own, and in the WHOLE range the full-scope roles read nothing else of this file
    const f = await pagesDownTo('FINANCE_ANALYST', floor);
    expect(
      entriesOf(f)
        .map((e) => e.action)
        .sort(),
    ).toEqual(['MANUAL_REFUND_REQUEST', 'OPS_MAIL_RESEND', 'PROMO_MINT', 'REFUND_APPROVE'].sort());
    expect(JSON.stringify(f)).not.toContain(secret);
    expect(JSON.stringify(f)).not.toContain('BREAK_GLASS');
    const su = it$.admin('SUPER_ADMIN');
    await setRolePermission(it$, await su, 'AUDIT_LOG_READ', [
      'FINANCE_ANALYST',
      'OPS_MANAGER',
      'STUDENT_SUPPORT',
      'SUPER_ADMIN',
      'WIKI_EDITOR',
    ]);
    try {
      for (const role of ['WIKI_EDITOR', 'STUDENT_SUPPORT'] as const) {
        const res = await get(role, '/api/v1/admin/audit-log?limit=200');
        expect([res.status, res.body['entries'], res.body['next_before_id']], role).toEqual([200, [], null]);
      }
    } finally {
      restoreRolePermissions((await su).id);
    }
  });

  it('[H-1] GET /telemetry/ai and /breakers: WIKI_EDITOR reads the Wiki subsystems and CB-04 only with no USD, no flag and no other breaker; STUDENT_SUPPORT reads statuses only; the full roles still read cost and CB-05 retained revenue', async () => {
    const row = (n: number, subsystem: string, outcome: string, cost: number): string =>
      `INSERT INTO econ.ai_usage_ledger (id, idempotency_key, subsystem, route, provider, family, model_or_sku, prompt_id, prompt_version, prompt_hash, estimated_cost_usd, outcome)
        VALUES ('${randomUUID()}', '${tag}-h1-${n}', '${subsystem}', 'r', 'elevenlabs', 'elevenlabs', 'm', 'p', '1', '${'a'.repeat(64)}', ${cost}, '${outcome}')`;
    adminCleanupTx([
      row(1, 'WIKI_BASELINE', 'OK', 0.5),
      row(2, 'VOICE', 'OK', 2.5),
      row(3, 'VOICE', 'ERROR', 0.5),
      `UPDATE econ.breaker_state SET state = 'RED', tripped_at = now(), metrics_json = '{"az_retained_gross_usd": 123456}', last_evaluated_at = now() WHERE breaker_id = 'CB-05'`,
      `UPDATE econ.breaker_state SET state = 'YELLOW', tripped_at = now(), last_evaluated_at = now() WHERE breaker_id = 'CB-04'`,
    ]);
    const money = ['cost_usd', 'daily_cost_usd', 'az_retained_gross_usd', '123456'];
    // failing control: Finance and Ops DO see the money and the retained revenue
    for (const role of ['FINANCE_ANALYST', 'OPS_MANAGER'] as const) {
      const t = await get(role, '/api/v1/admin/telemetry/ai');
      expect(JSON.stringify(t.body), role).toContain('cost_usd');
      expect(JSON.stringify(t.body), role).toContain('daily_cost_usd');
      expect(JSON.stringify((await get(role, '/api/v1/admin/breakers')).body), role).toContain(
        'az_retained_gross_usd',
      );
    }
    // WIKI_EDITOR: Wiki metrics only
    const wt = await get('WIKI_EDITOR', '/api/v1/admin/telemetry/ai');
    expect(wt.status).toBe(200);
    const wsubs = wt.body['subsystems'] as { subsystem: string; calls: number; outcomes: unknown }[];
    expect(wsubs.length).toBeGreaterThan(0);
    expect(wsubs.every((s) => s.subsystem.startsWith('WIKI_'))).toBe(true);
    expect(wsubs.find((s) => s.subsystem === 'WIKI_BASELINE')?.calls).toBeGreaterThanOrEqual(1);
    const wb = await get('WIKI_EDITOR', '/api/v1/admin/breakers');
    expect((wb.body['breakers'] as { breaker_id: string }[]).map((b) => b.breaker_id)).toEqual(['CB-04']);
    expect(wb.body['flags']).toEqual([]);
    for (const body of [wt.body, wb.body])
      for (const needle of money) expect(JSON.stringify(body), needle).not.toContain(needle);
    // STUDENT_SUPPORT: read-only status
    const st = await get('STUDENT_SUPPORT', '/api/v1/admin/telemetry/ai');
    const sb = await get('STUDENT_SUPPORT', '/api/v1/admin/breakers');
    const ssubs = st.body['subsystems'] as { subsystem: string; status: string }[];
    expect(ssubs.length).toBeGreaterThan(0);
    for (const s of ssubs) {
      expect(Object.keys(s).sort()).toEqual(['status', 'subsystem']);
      expect(['GREEN', 'DEGRADED', 'DOWN']).toContain(s.status);
    }
    const sbreakers = sb.body['breakers'] as { breaker_id: string; status: string }[];
    expect(sbreakers.find((b) => b.breaker_id === 'CB-05')).toEqual({ breaker_id: 'CB-05', status: 'DOWN' });
    expect(sbreakers.find((b) => b.breaker_id === 'CB-04')).toEqual({
      breaker_id: 'CB-04',
      status: 'DEGRADED',
    });
    for (const body of [st.body, sb.body]) {
      for (const needle of [...money, 'metrics', 'calls', 'outcomes', 'flag_key'])
        expect(JSON.stringify(body), needle).not.toContain(needle);
    }
  });
});
