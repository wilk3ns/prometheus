import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_ROLES, EXPERIMENT_SAFE_SLOT_PREFIXES, type AdminRole } from '@prometheus/contracts';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { auditCountOf, auditText, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { defaultCapabilitiesOf } from '../src/modules/admin/index.js';
import { KyselyBreakerInputs, evaluateCb03 } from '../src/modules/econ/index.js';

/**
 * [T7-M-0.2][ENG-T7 M-0 item 2; docs/12 safe-slot experiments; ENG-T6 F-27 CB-03][guardrails: protected slots are never experimented on (422), zero-PII audit rows, RBAC row per route] the
 * experiments routes (closes the T6 G7 422 IT) and the channel-spend routes over the REAL database as `ops_api_server`.
 */
describe('[T7-M-0.2][U-4] /observatory/experiments: safe slots only, 422 on a protected one', () => {
  let h: RouteHarness;
  const base = '/api/v1/admin/observatory/experiments';
  const key = (): string => `it_exp_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  const body = (over: Record<string, unknown> = {}) => ({
    experiment_key: key(),
    slot_key: 'landing.hero_cta',
    variants: ['control', 'warm'],
    traffic_pct: 10,
    ...over,
  });
  const REASON = 'raising traffic after the SRM check';
  const patch = (role: AdminRole, id: string, b: Record<string, unknown>) =>
    h.it$.request('PATCH', `${base}/${id}`, { token: h.token(role), body: { reason: REASON, ...b } });
  const row = (id: string): string =>
    adminSql(
      `SELECT status || ',' || traffic_pct || ',' || (started_at IS NOT NULL)::text || ',' || (stopped_at IS NOT NULL)::text FROM tel.product_experiment WHERE experiment_key = '${id}'`,
    );
  const count = (id: string): number =>
    Number(adminSql(`SELECT count(*) FROM tel.product_experiment WHERE experiment_key = '${id}'`));

  beforeAll(async () => {
    h = await openRouteHarness();
  });
  afterAll(async () => {
    adminSql(`DELETE FROM tel.product_experiment WHERE experiment_key LIKE 'it\\_exp\\_%'`);
    await h?.close();
  });

  it('creates a DRAFT experiment (201), lists it, and the audit row states ids, enums and counts only', async () => {
    const b = body();
    const res = await h.post('OPS_MANAGER', base, b);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      experiment_key: b.experiment_key,
      slot_key: 'landing.hero_cta',
      variants: ['control', 'warm'],
      status: 'DRAFT',
      traffic_pct: 10,
      started_at: null,
      stopped_at: null,
    });
    expect(row(b.experiment_key)).toBe('DRAFT,10,false,false');
    const list = await h.get('OPS_MANAGER', base);
    expect(list.status).toBe(200);
    expect(
      (list.body['experiments'] as Array<{ experiment_key: string }>).map((e) => e.experiment_key),
    ).toContain(b.experiment_key);
    const audit = auditText('EXPERIMENT_CREATED', `EXPERIMENT:${b.experiment_key}`);
    expect(audit).toContain('"experiment_status": "DRAFT"');
    expect(audit).toContain('"traffic_pct": 10');
    expect(audit).not.toContain('landing'); // the slot is configuration, not audit state
  });

  it.each(EXPERIMENT_SAFE_SLOT_PREFIXES)('a slot under the safe prefix %s is accepted', async (prefix) => {
    const res = await h.post('SUPER_ADMIN', base, body({ slot_key: `${prefix}.variant_x` }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it.each([
    ['a prefix that is not on the safe list', 'billing.hero'],
    ['a prefix that merely starts like a safe one', 'landing_extra.hero'],
    ['a protected concern behind a safe prefix: pricing', 'landing.pricing_table'],
    ['a protected concern behind a safe prefix: checkout', 'onboarding_copy.checkout_note'],
    ['a protected concern behind a safe prefix: consent', 'wiki_ui.consent_banner'],
    ['a protected concern behind a safe prefix: vat', 'parent_faq.vat_notice'],
    ['a protected concern behind a safe prefix: refund', 'match_layout.refund_row'],
    ['a protected concern behind a safe prefix: legal', 'landing.legal_footer'],
    ['a protected concern behind a safe prefix: disclosure', 'parent_faq.ai_disclosure'],
  ])('422 VALIDATION_FAILED on %s (%s) and NOTHING is stored', async (_why, slot) => {
    const b = body({ slot_key: slot });
    const res = await h.post('OPS_MANAGER', base, b);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body['code']).toBe('VALIDATION_FAILED');
    expect(count(b.experiment_key)).toBe(0);
    expect(auditCountOf('EXPERIMENT_CREATED', `EXPERIMENT:${b.experiment_key}`)).toBe(0);
  });

  it('the database CHECK is the last line: the same protected slot written straight to the table is refused by chk_experiment_safe_slot_prefix', () => {
    const id = key();
    const admin = adminSql(`SELECT id FROM ops.admin_user LIMIT 1`);
    expect(() =>
      adminSql(
        `INSERT INTO tel.product_experiment (experiment_key, slot_key, variants_json, created_by_admin_id)
         VALUES ('${id}', 'landing.pricing_table', '["a","b"]', '${admin}')`,
      ),
    ).toThrow(/chk_experiment_safe_slot_prefix/);
    // CONTROL: the identical statement with a safe slot is accepted
    adminSql(
      `INSERT INTO tel.product_experiment (experiment_key, slot_key, variants_json, created_by_admin_id)
       VALUES ('${id}', 'landing.hero_cta', '["a","b"]', '${admin}')`,
    );
    expect(count(id)).toBe(1);
  });

  it('a malformed body is 400 (not 422): shape is the schema, safety is the 422', async () => {
    for (const bad of [
      body({ variants: ['only_one'] }),
      body({ variants: ['a', 'a'] }),
      body({ variants: ['a', 'b', 'c', 'd', 'e'] }),
      body({ traffic_pct: 101 }),
      body({ experiment_key: 'Bad Key' }),
      { ...body(), extra: 1 },
    ])
      expect((await h.post('OPS_MANAGER', base, bad)).status, JSON.stringify(bad)).toBe(400);
  });

  it('the same experiment_key twice is 409 and the first stays untouched', async () => {
    const b = body();
    expect((await h.post('OPS_MANAGER', base, b)).status).toBe(201);
    const again = await h.post('OPS_MANAGER', base, { ...b, traffic_pct: 50 });
    expect([again.status, again.body['code']]).toEqual([409, 'STATE_CONFLICT']);
    expect(row(b.experiment_key)).toBe('DRAFT,10,false,false');
  });

  it('DRAFT -> RUNNING -> STOPPED: each step stamps its instant; a traffic change keeps the status; STOPPED is final', async () => {
    const b = body();
    await h.post('OPS_MANAGER', base, b);
    const id = b.experiment_key;
    const traffic = await patch('OPS_MANAGER', id, { traffic_pct: 25 });
    expect(traffic.status, JSON.stringify(traffic.body)).toBe(200);
    expect(row(id)).toBe('DRAFT,25,false,false');
    const running = await patch('OPS_MANAGER', id, { status: 'RUNNING' });
    expect(running.status).toBe(200);
    expect(running.body).toMatchObject({ status: 'RUNNING', traffic_pct: 25 });
    expect(row(id)).toBe('RUNNING,25,true,false');
    const stopped = await patch('SUPER_ADMIN', id, { status: 'STOPPED', traffic_pct: 0 });
    expect(stopped.status).toBe(200);
    expect(row(id)).toBe('STOPPED,0,true,true');
    // final: neither a status nor a traffic change reopens it
    for (const again of [{ status: 'RUNNING' }, { traffic_pct: 50 }]) {
      const res = await patch('OPS_MANAGER', id, again);
      expect([res.status, res.body['code']], JSON.stringify(again)).toEqual([409, 'STATE_CONFLICT']);
    }
    expect(row(id)).toBe('STOPPED,0,true,true');
    expect(auditCountOf('EXPERIMENT_UPDATED', `EXPERIMENT:${id}`)).toBe(3);
    const audit = auditText('EXPERIMENT_UPDATED', `EXPERIMENT:${id}`);
    expect(audit).toContain('"experiment_status": "RUNNING"');
    expect(audit).toContain('"experiment_status": "STOPPED"');
  });

  it("[C-4] a PATCH needs a justification of at least 12 characters, stored in the admin audit log as the row's reason; without it nothing changes", async () => {
    const b = body();
    await h.post('OPS_MANAGER', base, b);
    const id = b.experiment_key;
    const raw = (payload: Record<string, unknown>) =>
      h.it$.request('PATCH', `${base}/${id}`, { token: h.token('OPS_MANAGER'), body: payload });
    for (const bad of [
      { traffic_pct: 40 },
      { traffic_pct: 40, reason: '' },
      { traffic_pct: 40, reason: 'too short' },
      { traffic_pct: 40, reason: '   padded    ' },
      { traffic_pct: 40, reason: 'x'.repeat(501) },
    ])
      expect((await raw(bad)).status, JSON.stringify(bad)).toBe(400);
    expect(row(id)).toBe('DRAFT,10,false,false');
    expect(auditCountOf('EXPERIMENT_UPDATED', `EXPERIMENT:${id}`)).toBe(0);
    // control: exactly 12 characters passes and is the audit reason
    const ok = await raw({ traffic_pct: 40, reason: 'twelve chars' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(
      adminSql(
        `SELECT reason FROM ops.admin_audit_log WHERE action = 'EXPERIMENT_UPDATED' AND target_id = 'EXPERIMENT:${id}'`,
      ),
    ).toBe('twelve chars');
  });

  it('a PATCH naming nothing is 400, an unknown experiment 404, a key that cannot name one 404; the slot and the variants are not patchable', async () => {
    const b = body();
    await h.post('OPS_MANAGER', base, b);
    for (const bad of [
      {},
      { status: 'DRAFT' },
      { slot_key: 'landing.other' },
      { variants: ['a', 'b'] },
      { traffic_pct: -1 },
    ])
      expect((await patch('OPS_MANAGER', b.experiment_key, bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await patch('OPS_MANAGER', 'it_exp_unknown_key', { status: 'RUNNING' })).status).toBe(404);
    expect((await patch('OPS_MANAGER', 'NOT%20A%20KEY', { status: 'RUNNING' })).status).toBe(404);
    expect(row(b.experiment_key)).toBe('DRAFT,10,false,false');
  });

  it.each(ADMIN_ROLES)(
    '%s: the role set of each route is the seeded capability (reads OBS_CORE_READ, writes EXPERIMENT_WORK)',
    async (role) => {
      const may = defaultCapabilitiesOf(role);
      const b = body();
      expect((await h.get(role, base)).status).toBe(may.has('OBS_CORE_READ') ? 200 : 403);
      const create = await h.post(role, base, b);
      expect(create.status).toBe(may.has('EXPERIMENT_WORK') ? 201 : 403);
      expect(count(b.experiment_key)).toBe(may.has('EXPERIMENT_WORK') ? 1 : 0);
      const edit = await patch(role, b.experiment_key, { status: 'RUNNING' });
      // a role without the capability is refused BEFORE the row is looked at; one with it reaches the row (200 if it created one, 404 otherwise)
      expect(edit.status).toBe(may.has('EXPERIMENT_WORK') ? 200 : 403);
    },
  );

  it('401 without a session', async () => {
    expect((await h.it$.request('GET', base)).status).toBe(401);
    expect((await h.it$.request('POST', base, { body: body() })).status).toBe(401);
    expect((await h.it$.request('PATCH', `${base}/x`, { body: { status: 'RUNNING' } })).status).toBe(401);
  });
});

describe('[T7-M-0.2][CB-03] /economics/channel-spend: one figure per day, channel and source, read by the breaker', () => {
  let h: RouteHarness;
  const base = '/api/v1/admin/economics/channel-spend';
  const day = (offset = 0): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const channel = `it${randomUUID().replaceAll('-', '').slice(0, 8)}`;
  const target = (d: string, utm = 'brand'): string => `CHANNEL_SPEND:${d}.${channel}.${utm}`;
  const spend = (d: string, utm = 'brand'): string =>
    adminSql(
      `SELECT coalesce((SELECT spend_usd_micros::text FROM econ.channel_spend_daily WHERE day = '${d}' AND channel = '${channel}' AND utm_source = '${utm}'), 'none')`,
    );

  beforeAll(async () => {
    h = await openRouteHarness();
  });
  afterAll(async () => {
    adminSql(`DELETE FROM econ.channel_spend_daily WHERE channel = '${channel}'`);
    await h?.close();
  });

  it('a new cell is 201; entering it again CORRECTS it in place (200) and the audit row carries the old and the new spend in cents', async () => {
    const d = day(-1);
    const first = await h.post('FINANCE_ANALYST', base, {
      day: d,
      channel,
      utm_source: 'brand',
      spend_usd_micros: 12_340_000,
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({
      day: d,
      channel,
      utm_source: 'brand',
      spend_usd_micros: 12_340_000,
      created: true,
    });
    expect(spend(d)).toBe('12340000');
    const second = await h.post('OPS_MANAGER', base, {
      day: d,
      channel,
      utm_source: 'brand',
      spend_usd_micros: 20_000_000,
    });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body['created']).toBe(false);
    expect(spend(d)).toBe('20000000');
    expect(
      Number(
        adminSql(
          `SELECT count(*) FROM econ.channel_spend_daily WHERE channel = '${channel}' AND day = '${d}'`,
        ),
      ),
    ).toBe(1);
    const audit = auditText('CHANNEL_SPEND_SET', target(d));
    expect(audit).toContain('"spend_cents": 1234');
    expect(audit).toContain('"spend_cents": 2000');
    expect(auditCountOf('CHANNEL_SPEND_SET', target(d))).toBe(2);
  });

  it('the list is newest day first and carries the cell, never an address or a name', async () => {
    const d = day(-2);
    await h.post('SUPER_ADMIN', base, {
      day: d,
      channel,
      utm_source: 'google_cpc',
      spend_usd_micros: 5_000_000,
    });
    const res = await h.get('FINANCE_ANALYST', base);
    expect(res.status).toBe(200);
    expect(res.body['window_days']).toBe(90);
    const entries = (res.body['entries'] as Array<Record<string, unknown>>).filter(
      (e) => e['channel'] === channel,
    );
    expect(entries.map((e) => e['day'])).toEqual(
      [...entries.map((e) => e['day'] as string)].sort().reverse(),
    );
    expect(entries.find((e) => e['utm_source'] === 'google_cpc')).toMatchObject({
      day: d,
      spend_usd_micros: 5_000_000,
    });
    expect(Object.keys(entries[0] ?? {}).sort()).toEqual(
      ['channel', 'created_at', 'day', 'entered_by_admin_id', 'spend_usd_micros', 'utm_source'].sort(),
    );
  });

  it('CB-03 becomes live: an entered spend is what the breaker input reads, and a spend above the red line with no customers evaluates RED (a small one stays GREEN)', async () => {
    const conn = itConnection('app_core');
    const app: Database = await connectAs('app_core', conn);
    try {
      const inputs = new KyselyBreakerInputs(app, new Set());
      const live = `${channel}b`;
      const big = await h.post('FINANCE_ANALYST', base, {
        day: day(-1),
        channel: live,
        utm_source: 'brand',
        spend_usd_micros: 600_000_000,
      });
      expect(big.status, JSON.stringify(big.body)).toBe(201);
      const small = await h.post('FINANCE_ANALYST', base, {
        day: day(-1),
        channel: `${channel}s`,
        utm_source: 'brand',
        spend_usd_micros: 100_000_000,
      });
      expect(small.status).toBe(201);
      const channels = (await inputs.cb03()).channels;
      const bigWindow = channels.find((c) => c.channel === live);
      const smallWindow = channels.find((c) => c.channel === `${channel}s`);
      expect(bigWindow).toMatchObject({ spendUsd7d: 600, customers7d: 0, spendUsd14d: 600 });
      expect(smallWindow).toMatchObject({ spendUsd7d: 100, customers7d: 0 });
      expect(evaluateCb03({ channels: bigWindow === undefined ? [] : [bigWindow] }).state).toBe('RED');
      // CONTROL: the same evaluation of the small channel does not trip (below the 250 USD floor)
      expect(evaluateCb03({ channels: smallWindow === undefined ? [] : [smallWindow] }).state).toBe('GREEN');
    } finally {
      await app.destroy();
      adminSql(`DELETE FROM econ.channel_spend_daily WHERE channel IN ('${channel}b', '${channel}s')`);
    }
  });

  it.each([
    ['a day in the future', { day: day(2), channel: 'x1', utm_source: 'brand', spend_usd_micros: 1 }],
    ['a negative spend', { day: day(-1), channel: 'x1', utm_source: 'brand', spend_usd_micros: -1 }],
    [
      'a spend above the cap',
      { day: day(-1), channel: 'x1', utm_source: 'brand', spend_usd_micros: 100_000_000_001 },
    ],
    ['a fractional spend', { day: day(-1), channel: 'x1', utm_source: 'brand', spend_usd_micros: 1.5 }],
    [
      'a channel that is too long for the audit target',
      { day: day(-1), channel: 'x'.repeat(17), utm_source: 'brand', spend_usd_micros: 1 },
    ],
    [
      'a utm_source that is too long for the audit target',
      { day: day(-1), channel: 'x1', utm_source: 'u'.repeat(33), spend_usd_micros: 1 },
    ],
    ['an upper-case channel', { day: day(-1), channel: 'Paid', utm_source: 'brand', spend_usd_micros: 1 }],
    [
      'a date that is not a date',
      { day: '2026-13-40', channel: 'x1', utm_source: 'brand', spend_usd_micros: 1 },
    ],
    ['an unknown key', { day: day(-1), channel: 'x1', utm_source: 'brand', spend_usd_micros: 1, note: 'x' }],
  ])('400 on %s and nothing is stored', async (_why, b) => {
    const res = await h.post('SUPER_ADMIN', base, b);
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(
      Number(
        adminSql(
          `SELECT count(*) FROM econ.channel_spend_daily WHERE channel IN ('x1', '${'x'.repeat(17)}', 'Paid')`,
        ),
      ),
    ).toBe(0);
  });

  it.each(ADMIN_ROLES)(
    '%s: reads follow REFUND_LEDGER_READ, writes follow CHANNEL_SPEND_WORK',
    async (role) => {
      const may = defaultCapabilitiesOf(role);
      const d = day(-3);
      const b = {
        day: d,
        channel,
        utm_source: `r_${role.toLowerCase().slice(0, 8)}`,
        spend_usd_micros: 1_000_000,
      };
      expect((await h.get(role, base)).status).toBe(may.has('REFUND_LEDGER_READ') ? 200 : 403);
      const res = await h.post(role, base, b);
      expect(res.status, JSON.stringify(res.body)).toBe(may.has('CHANNEL_SPEND_WORK') ? 201 : 403);
      expect(spend(d, b.utm_source)).toBe(may.has('CHANNEL_SPEND_WORK') ? '1000000' : 'none');
    },
  );

  it('the capability seed is exactly what the code catalogue says (FINANCE_ANALYST, OPS_MANAGER, SUPER_ADMIN write; the others do not)', () => {
    expect(
      adminSql(
        `SELECT array_to_string(roles, ',') FROM ops.role_permission WHERE capability = 'CHANNEL_SPEND_WORK'`,
      ),
    ).toBe('FINANCE_ANALYST,OPS_MANAGER,SUPER_ADMIN');
    expect(
      adminSql(
        `SELECT array_to_string(roles, ',') FROM ops.role_permission WHERE capability = 'EXPERIMENT_WORK'`,
      ),
    ).toBe('OPS_MANAGER,SUPER_ADMIN');
  });

  it('401 without a session', async () => {
    expect((await h.it$.request('GET', base)).status).toBe(401);
    expect((await h.it$.request('POST', base, { body: {} })).status).toBe(401);
  });
});
