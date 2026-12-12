import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminCleanupTx, adminSql } from '@prometheus/db/testing';
import { openOpsApiIt, type OpsApiIt } from './support/ops-api-it.js';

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
      `UPDATE econ.breaker_state SET state = 'GREEN', tripped_at = NULL, metrics_json = '{}' WHERE breaker_id = 'CB-02'`,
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
});
