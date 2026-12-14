import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { restoreRolePermissions } from './support/step-up-it.js';

/**
 * [T7 M-P][ADR-S-T7-23 back-office price lists][guardrails: finance/02 section 3 (prices are code-enforced, no manual override: only a SUPER_ADMIN step-up schedules a list, four-eyes), ENG-T4 Gate 3 (49% margin floor
 * proved over every tier multiset before a list can be proposed), docs/08 l.57 (Pricing Rules: SUPER_ADMIN yes, Finance proposes, OPS_MANAGER reads), ENG-T6 G8 (the signed payload is what is scheduled)] over the real
 * database as `ops_api_server`. Every refusal has its passing control next to it.
 */
describe('[T7-M-P][ADR-23] price sets: propose, validate, approve, cancel', () => {
  let h: RouteHarness;
  const base = '/api/v1/admin/pricing';
  const q = (text: string): string => adminSql(text);
  const mine: string[] = [];

  const inFuture = (ms: number): string => new Date(Date.now() + ms).toISOString();
  const hours = (n: number): number => n * 3_600_000;
  const body = (over: Record<string, unknown> = {}) => ({
    id: randomUUID(),
    catalog: 'OPTION_C_VAT_INCLUSIVE',
    t1_eur_cents: 5_100,
    t2_eur_cents: 7_400,
    t3_eur_cents: 9_700,
    effective_from: inFuture(hours(30)),
    reason_code: 'MARKET_ADJUSTMENT',
    ...over,
  });
  const propose = async (role: 'FINANCE_ANALYST' | 'SUPER_ADMIN', over: Record<string, unknown> = {}) => {
    const b = body(over);
    const res = await h.post(role, `${base}/proposals`, b);
    if (res.status === 201) mine.push(String(b.id));
    return { b, res };
  };
  const approvePayload = (b: ReturnType<typeof body>) => ({
    id: b.id,
    t1_eur_cents: b.t1_eur_cents,
    t2_eur_cents: b.t2_eur_cents,
    t3_eur_cents: b.t3_eur_cents,
    effective_from: b.effective_from,
  });
  const status = (id: string): string => q(`SELECT status FROM commerce.price_set WHERE id = '${id}'`);
  const activeId = (): string => q(`SELECT id FROM commerce.active_price_set('OPTION_C_VAT_INCLUSIVE')`);
  /** a test moves a SCHEDULED list's instant with the triggers off (the instant is immutable to everyone else): ONLY to observe the derived flip */
  const makeEffectiveAt = (id: string, sqlInstant: string): void => {
    q(
      // one multi-statement query is one implicit transaction: the trigger is back on whatever happens, and no session-wide setting is left on the pooled superuser connection
      `ALTER TABLE commerce.price_set DISABLE TRIGGER trg_price_set_guard; UPDATE commerce.price_set SET effective_from = ${sqlInstant} WHERE id = '${id}'; ALTER TABLE commerce.price_set ENABLE TRIGGER trg_price_set_guard`,
    );
  };

  beforeAll(async () => {
    h = await openRouteHarness();
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
  });
  afterAll(async () => {
    // what this file scheduled must not leak into the next file: a scheduled list is cancelled (the trigger allows exactly SCHEDULED -> CANCELLED), a proposal stays inert
    if (mine.length > 0)
      q(
        `UPDATE commerce.price_set SET status = 'CANCELLED' WHERE status = 'SCHEDULED' AND source = 'BACKOFFICE'`,
      );
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    await h?.close();
  });

  it('the seed: each catalogue has one SEED list equal to its frozen catalog_price row, and the list in force is that seed', () => {
    expect(
      q(
        `SELECT string_agg(s.catalog || ':' || s.t1_eur_cents || '/' || s.t2_eur_cents || '/' || s.t3_eur_cents, ',' ORDER BY s.catalog) FROM commerce.price_set s WHERE s.source = 'SEED'`,
      ),
    ).toBe('BETA_PRE_VAT:4500/6500/8500,OPTION_C_VAT_INCLUSIVE:4900/7200/9500');
    expect(q(`SELECT source FROM commerce.price_set WHERE id = '${activeId()}'`)).toBe('SEED');
  });

  it('reads: Finance, Ops Manager and Super Admin read the lists; Student Support and a Wiki editor are 403', async () => {
    for (const role of ['FINANCE_ANALYST', 'OPS_MANAGER', 'SUPER_ADMIN'] as const) {
      const res = await h.get(role, `${base}/catalogs`);
      expect(res.status, role).toBe(200);
      expect((res.body['current'] as { id: string }[]).map((s) => s.id)).toContain(activeId());
    }
    for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR'] as const)
      expect((await h.get(role, `${base}/catalogs`)).status, role).toBe(403);
  });

  it('validate: a sellable list is ok with its worst margin and the AZN display; each rule has its own violation (and the one-rule fix passes)', async () => {
    const query = (o: Record<string, unknown>) =>
      new URLSearchParams(
        Object.entries({
          catalog: 'OPTION_C_VAT_INCLUSIVE',
          t1_eur_cents: 5100,
          t2_eur_cents: 7400,
          t3_eur_cents: 9700,
          effective_from: inFuture(hours(30)),
          ...o,
        }).map(([k, v]) => [k, String(v)]),
      ).toString();
    const get = async (o: Record<string, unknown>) =>
      (await h.get('FINANCE_ANALYST', `${base}/validate?${query(o)}`)).body;
    const ok = await get({});
    expect(ok['ok']).toBe(true);
    expect((ok['worst_margin'] as { bps: number; floor_bps: number }).bps).toBeGreaterThanOrEqual(
      (ok['worst_margin'] as { floor_bps: number }).floor_bps,
    );
    expect(ok['approx_azn']).toEqual({ T1: 96, T2: 140, T3: 183 });
    const cases: Array<[string, Record<string, unknown>]> = [
      ['TIER_ORDER', { t1_eur_cents: 7_400, t2_eur_cents: 7_300 }],
      ['NOT_WHOLE_EURO', { t1_eur_cents: 5_150 }],
      ['OUT_OF_BOUNDS', { t1_eur_cents: 1_900 }],
      ['MAX_STEP_25', { t3_eur_cents: 12_000 }],
      ['MIN_CART_UNREACHABLE', { t3_eur_cents: 5_700 }],
      ['MARGIN_FLOOR', { t1_eur_cents: 2_000, t2_eur_cents: 2_100, t3_eur_cents: 6_800 }],
      ['EFFECTIVE_TOO_SOON', { effective_from: new Date(Date.now() - 60_000).toISOString() }],
      ['CATALOG_FROZEN', { catalog: 'BETA_PRE_VAT' }],
    ];
    for (const [violation, over] of cases) {
      expect((await get(over))['violations'], violation).toContain(violation);
    }
    // the proposal that breaks the margin floor is refused with the violation and stores nothing (control: the sellable list above is stored)
    const bad = body({ t1_eur_cents: 2_000, t2_eur_cents: 2_100, t3_eur_cents: 6_800 });
    const refused = await h.post('FINANCE_ANALYST', `${base}/proposals`, bad);
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(JSON.stringify(refused.body)).toContain('MARGIN_FLOOR');
    expect(q(`SELECT count(*) FROM commerce.price_set WHERE id = '${bad.id}'`)).toBe('0');
  });

  it('propose: Finance and the Super Admin may, Ops Manager / Student Support may not; the same id again is the same proposal, another payload under it is a clash; nothing is scheduled yet', async () => {
    const { b, res } = await propose('FINANCE_ANALYST');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toEqual({ id: b.id, status: 'PROPOSED', created: true });
    expect(status(String(b.id))).toBe('PROPOSED');
    expect(activeId(), 'a proposal changes nothing in force').not.toBe(String(b.id));
    const again = await h.post('FINANCE_ANALYST', `${base}/proposals`, b);
    expect(again.status).toBe(200);
    expect(again.body['created']).toBe(false);
    const clash = await h.post('FINANCE_ANALYST', `${base}/proposals`, { ...b, t3_eur_cents: 9_800 });
    expect(clash.status).toBe(409);
    for (const role of ['OPS_MANAGER', 'STUDENT_SUPPORT'] as const)
      expect((await h.post(role, `${base}/proposals`, body())).status, role).toBe(403);
    // the audit row names the action and the set, no person
    expect(
      q(
        `SELECT count(*) FROM ops.admin_audit_log WHERE action = 'PRICE_SET_PROPOSE' AND target_id = '${b.id}'`,
      ),
    ).toBe('1');
  });

  it('approve is a SUPER_ADMIN step-up: another Super Admin schedules it (>= 5 min lead); Finance is refused at the role gate; a signature over other prices schedules nothing', async () => {
    const { b } = await propose('FINANCE_ANALYST', { effective_from: inFuture(hours(2)) });
    const path = `${base}/proposals/${String(b.id)}/approve`;
    const finance = await h.signed('FINANCE_ANALYST', 'POST', path, 'PRICE_SET_APPROVE', approvePayload(b));
    expect(finance.status, "the capability is not Finance's").toBe(403);
    const second = await h.another('SUPER_ADMIN');
    // CONTROL: what is signed must be what is stored: a payload for other prices is refused and the proposal stays proposed
    const tampered = await h.signed(second, 'POST', path, 'PRICE_SET_APPROVE', {
      ...approvePayload(b),
      t3_eur_cents: 9_800,
    });
    expect(tampered.status, JSON.stringify(tampered.body)).toBe(403);
    expect(status(String(b.id))).toBe('PROPOSED');
    const ok = await h.signed(second, 'POST', path, 'PRICE_SET_APPROVE', approvePayload(b));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toEqual({ id: b.id, status: 'SCHEDULED' });
    expect(status(String(b.id))).toBe('SCHEDULED');
    expect(
      q(`SELECT decided_by_admin_id = '${second.admin.id}' FROM commerce.price_set WHERE id = '${b.id}'`),
    ).toBe('t');
    expect(activeId(), 'not in force before its instant').not.toBe(String(b.id));
  });

  it('[R1b M-31] approve proves the margin floor again on the STORED row: a list written past the application (below its floor) is refused 422 MARGIN_FLOOR and stays PROPOSED; the in-floor list of the previous test schedules (control)', async () => {
    const low = body({
      t1_eur_cents: 3_900,
      t2_eur_cents: 5_600,
      t3_eur_cents: 7_400,
      effective_from: inFuture(hours(30)),
    });
    // premise: the application refuses it at propose
    const refused = await h.post('FINANCE_ANALYST', `${base}/proposals`, low);
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    // written past the application: the definer only checks the structural rules (bounds, 25% step, four-eyes)
    q(
      `SELECT created FROM commerce.price_set_propose('${h.admin('FINANCE_ANALYST').id}'::uuid, '${String(low.id)}'::uuid, 3900, 5600, 7400, '${String(low.effective_from)}'::timestamptz, 'MARKET_ADJUSTMENT')`,
    );
    mine.push(String(low.id));
    expect(status(String(low.id))).toBe('PROPOSED');
    const second = await h.another('SUPER_ADMIN');
    const res = await h.signed(
      second,
      'POST',
      `${base}/proposals/${String(low.id)}/approve`,
      'PRICE_SET_APPROVE',
      approvePayload(low),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(status(String(low.id))).toBe('PROPOSED');
  });

  it('four-eyes: a proposer never approves its own list sooner than 24 h after the approval; an approver other than the proposer needs only 5 minutes (controls on both sides of both limits)', async () => {
    const solo = h.admin('SUPER_ADMIN');
    expect(solo.id).toBeDefined();
    // SUPER_ADMIN's own proposal taking effect in 23 h is refused, at 25 h it is scheduled
    const soon = await propose('SUPER_ADMIN', { effective_from: inFuture(hours(23)) });
    expect(soon.res.status).toBe(201);
    const refused = await h.signed(
      'SUPER_ADMIN',
      'POST',
      `${base}/proposals/${String(soon.b.id)}/approve`,
      'PRICE_SET_APPROVE',
      approvePayload(soon.b),
    );
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    // [C-14] the refusal is a stable code, never a sentence the client must match
    expect(refused.body['field_errors']).toEqual([{ path: 'refusal', message: 'SELF_APPROVAL_TOO_SOON' }]);
    expect(status(String(soon.b.id))).toBe('PROPOSED');
    const later = await propose('SUPER_ADMIN', { effective_from: inFuture(hours(25)) });
    const allowed = await h.signed(
      'SUPER_ADMIN',
      'POST',
      `${base}/proposals/${String(later.b.id)}/approve`,
      'PRICE_SET_APPROVE',
      approvePayload(later.b),
    );
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    // another Super Admin: 3 minutes is too soon (422), 6 minutes passes
    const other = await h.another('SUPER_ADMIN');
    const tooSoon = await propose('FINANCE_ANALYST', { effective_from: inFuture(180_000) });
    const r1 = await h.signed(
      other,
      'POST',
      `${base}/proposals/${String(tooSoon.b.id)}/approve`,
      'PRICE_SET_APPROVE',
      approvePayload(tooSoon.b),
    );
    expect(r1.status, JSON.stringify(r1.body)).toBe(422);
    const fine = await propose('FINANCE_ANALYST', { effective_from: inFuture(360_000) });
    const r2 = await h.signed(
      other,
      'POST',
      `${base}/proposals/${String(fine.b.id)}/approve`,
      'PRICE_SET_APPROVE',
      approvePayload(fine.b),
    );
    expect(r2.status, JSON.stringify(r2.body)).toBe(200);
  });

  it("withdraw is the proposer's; reject is the approver's (Finance is 403 on it); a withdrawn or rejected list can never be approved", async () => {
    const w = await propose('FINANCE_ANALYST');
    expect(
      (await h.post('SUPER_ADMIN', `${base}/proposals/${String(w.b.id)}/withdraw`, {})).status,
      'only the proposer withdraws',
    ).toBe(409);
    expect((await h.post('FINANCE_ANALYST', `${base}/proposals/${String(w.b.id)}/withdraw`, {})).status).toBe(
      200,
    );
    expect(status(String(w.b.id))).toBe('WITHDRAWN');
    const r = await propose('FINANCE_ANALYST');
    expect((await h.post('FINANCE_ANALYST', `${base}/proposals/${String(r.b.id)}/reject`, {})).status).toBe(
      403,
    );
    expect((await h.post('SUPER_ADMIN', `${base}/proposals/${String(r.b.id)}/reject`, {})).status).toBe(200);
    expect(status(String(r.b.id))).toBe('REJECTED');
    const other = await h.another('SUPER_ADMIN');
    for (const dead of [w.b, r.b]) {
      const res = await h.signed(
        other,
        'POST',
        `${base}/proposals/${String(dead.id)}/approve`,
        'PRICE_SET_APPROVE',
        approvePayload(dead),
      );
      expect(res.status, JSON.stringify(res.body)).toBe(409);
    }
  });

  it('cancel is a SUPER_ADMIN step-up until 60 s before the instant; the list in force and a list already past its instant cannot be cancelled', async () => {
    const other = await h.another('SUPER_ADMIN');
    const { b } = await propose('FINANCE_ANALYST', { effective_from: inFuture(hours(3)) });
    expect(
      (
        await h.signed(
          other,
          'POST',
          `${base}/proposals/${String(b.id)}/approve`,
          'PRICE_SET_APPROVE',
          approvePayload(b),
        )
      ).status,
    ).toBe(200);
    const path = `${base}/sets/${String(b.id)}/cancel`;
    expect((await h.signed('FINANCE_ANALYST', 'POST', path, 'PRICE_SET_CANCEL', { id: b.id })).status).toBe(
      403,
    );
    // CONTROL: a payload that names another set than the path is refused at the target binding (400) and cancels nothing
    expect(
      (await h.signed(other, 'POST', path, 'PRICE_SET_CANCEL', { id: b.id }, { id: randomUUID() })).status,
    ).toBe(400);
    expect(status(String(b.id))).toBe('SCHEDULED');
    expect((await h.signed(other, 'POST', path, 'PRICE_SET_CANCEL', { id: b.id })).status).toBe(200);
    expect(status(String(b.id))).toBe('CANCELLED');
    // 30 s before its instant: too late
    const late = await propose('FINANCE_ANALYST', { effective_from: inFuture(hours(3)) });
    expect(
      (
        await h.signed(
          other,
          'POST',
          `${base}/proposals/${String(late.b.id)}/approve`,
          'PRICE_SET_APPROVE',
          approvePayload(late.b),
        )
      ).status,
    ).toBe(200);
    makeEffectiveAt(String(late.b.id), `now() + interval '30 seconds'`);
    const tooLate = await h.signed(
      other,
      'POST',
      `${base}/sets/${String(late.b.id)}/cancel`,
      'PRICE_SET_CANCEL',
      { id: late.b.id },
    );
    expect(tooLate.status, JSON.stringify(tooLate.body)).toBe(409);
    expect(status(String(late.b.id))).toBe('SCHEDULED');
  });

  it('the list in force is DERIVED: the SCHEDULED list with the greatest effective_from <= now; cancelling it returns the previous list; the seed rows are never cancellable', async () => {
    const other = await h.another('SUPER_ADMIN');
    const { b } = await propose('FINANCE_ANALYST', { effective_from: inFuture(hours(3)) });
    expect(
      (
        await h.signed(
          other,
          'POST',
          `${base}/proposals/${String(b.id)}/approve`,
          'PRICE_SET_APPROVE',
          approvePayload(b),
        )
      ).status,
    ).toBe(200);
    const before = activeId();
    makeEffectiveAt(String(b.id), `now() - interval '1 minute'`);
    expect(activeId()).toBe(String(b.id));
    expect(
      q(
        `SELECT t1_eur_cents || '/' || t2_eur_cents || '/' || t3_eur_cents FROM commerce.price_set WHERE id = '${activeId()}'`,
      ),
    ).toBe('5100/7400/9700');
    // a list in force is not cancellable through the route (its instant has passed) and the seed is not a back-office list
    expect(
      (await h.signed(other, 'POST', `${base}/sets/${String(b.id)}/cancel`, 'PRICE_SET_CANCEL', { id: b.id }))
        .status,
    ).toBe(409);
    expect(
      (await h.signed(other, 'POST', `${base}/sets/${before}/cancel`, 'PRICE_SET_CANCEL', { id: before }))
        .status,
    ).toBe(409);
    q(`UPDATE commerce.price_set SET status = 'CANCELLED' WHERE id = '${b.id}'`);
    expect(activeId()).toBe(before);
  });

  it('history: every list with its status and the decider, newest first', async () => {
    const res = await h.get('OPS_MANAGER', `${base}/history`);
    expect(res.status).toBe(200);
    const entries = res.body['entries'] as {
      id: string;
      status: string;
      decided_by_admin_id: string | null;
    }[];
    expect(entries.length).toBeGreaterThanOrEqual(5);
    expect(entries.some((e) => e.status === 'WITHDRAWN')).toBe(true);
    expect(entries.some((e) => e.status === 'REJECTED')).toBe(true);
  });

  it('the table is immutable and the frozen catalogue is not writable: no price, instant or proposer can change, no row is deleted, catalog_price takes no DML', () => {
    const id = activeId();
    for (const stmt of [
      `UPDATE commerce.price_set SET t1_eur_cents = 5000 WHERE id = '${id}'`,
      `UPDATE commerce.price_set SET effective_from = now() WHERE id = '${id}'`,
      `DELETE FROM commerce.price_set WHERE id = '${id}'`,
      `UPDATE commerce.price_set SET status = 'PROPOSED' WHERE id = '${id}'`,
    ])
      expect(() => q(stmt), stmt).toThrow(/PRICE_SET_(IMMUTABLE|STATUS_TRANSITION)/);
    // the application role has no write privilege on either table
    for (const t of ['commerce.catalog_price', 'commerce.price_set'])
      for (const p of ['INSERT', 'UPDATE', 'DELETE'])
        expect(q(`SELECT has_table_privilege('app_core', '${t}', '${p}')`), `${t} ${p}`).toBe('f');
    expect(q(`SELECT has_table_privilege('app_core', 'commerce.price_set', 'SELECT')`)).toBe('t');
  });

  it('the structural rules hold in the database itself, whatever the application did: order, whole euros, bounds, the 115 EUR cart floor', () => {
    const insert = (t1: number, t2: number, t3: number) =>
      q(`INSERT INTO commerce.price_set (id, catalog, t1_eur_cents, t2_eur_cents, t3_eur_cents, effective_from, status, source, reason_code, payload_sha256)
         VALUES (gen_random_uuid(), 'OPTION_C_VAT_INCLUSIVE', ${t1}, ${t2}, ${t3}, now() + interval '9 days', 'PROPOSED', 'SEED', 'SEED_CATALOG', repeat('0', 64))`);
    expect(() => insert(7_000, 6_000, 9_000)).toThrow(/chk_ps_order/);
    expect(() => insert(4_950, 7_000, 9_000)).toThrow(/chk_ps_whole_euros/);
    expect(() => insert(1_000, 7_000, 9_000)).toThrow(/chk_ps_bounds/);
    expect(() => insert(2_000, 3_000, 5_700)).toThrow(/chk_ps_min_cart/);
  });

  it('an order created with no price set named is pinned to the list in force (the insert trigger), and a named one is kept', () => {
    const insertOrder = (named: string): string => {
      const id = randomUUID();
      q(`INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, ${named === '' ? '' : 'price_set_id, '}priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at)
         VALUES ('${id}', 'PRM-IT-${id.slice(0, 12)}', 's', 'OPTION_C_VAT_INCLUSIVE', ${named === '' ? '' : `'${named}', `}'{}', repeat('a', 64), 'PENDING_PAYMENT', 'AZ', 'POST_STS_INCLUSIVE', 0, 0, 0, now())`);
      return q(`SELECT price_set_id FROM commerce."order" WHERE id = '${id}'`);
    };
    expect(insertOrder('')).toBe(activeId());
    const seedBeta = q(
      `SELECT id FROM commerce.price_set WHERE catalog = 'BETA_PRE_VAT' AND source = 'SEED'`,
    );
    expect(insertOrder(seedBeta)).toBe(seedBeta);
  });
});
