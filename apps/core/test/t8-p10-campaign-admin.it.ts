import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AdminCampaignsResponse, CampaignValidation } from '@prometheus/contracts';
import { isCopyKey } from '@prometheus/copy';
import { adminSql } from '@prometheus/db/testing';
import { payloadSha256 } from '@prometheus/kernel';
import { SALE_COPY_KEYS } from '../src/modules/commerce/domain/campaign-policy.js';
import { auditCountOf, openRouteHarness, type Caller, type RouteHarness } from './support/admin-route-it.js';
import { FOUNDING_BETA_ID, openSeatHeadroom } from './support/campaign-seats-it.js';
import {
  campaignStatus,
  plantCampaign,
  restoreSeed,
  retireBackofficeCampaigns,
  setSeedAside,
} from './support/campaign-it.js';
import { restoreRolePermissions } from './support/step-up-it.js';
import { assertT8Campaigns } from '../../../scripts/db-campaigns.mjs';
import { runPreflight } from '../../../scripts/db-rollback-preflights.mjs';

/**
 * [ENG-T8 P10][ADR-S-T8-10 Campaign R5][guardrails: docs/08 l.57 (Pricing Rules: SUPER_ADMIN decides, Finance proposes, Ops reads), ENG-T6 G8 (the signed payload is what is scheduled), ENG-T4 Gate 3,
 * founder directive (seat counts are back-office only)] the back-office campaigns over the real database as `ops_api_server`: the state matrix with every refusal next to its passing control, the
 * payload-hash parity between the SQL and the kernel, the step-up bound to the payload inside the definer, the row guard, and the database checks of `db:verify`.
 */
describe('[T8-P10][ADR-S-T8-10] price campaigns: propose, decide, cancel, end', () => {
  let h: RouteHarness;
  const base = '/api/v1/admin/pricing/campaigns';
  const q = (text: string): string => adminSql(text).trim();
  const hour = 3_600_000;
  const day = 24 * hour;
  const iso = (ms: number): string => new Date(Date.now() + ms).toISOString();

  beforeAll(async () => {
    h = await openRouteHarness();
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    setSeedAside();
  });
  afterEach(() => retireBackofficeCampaigns());
  afterAll(async () => {
    retireBackofficeCampaigns();
    restoreSeed();
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    await h?.close();
  });

  const body = (over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    return {
      id,
      code: `T8_${id.replaceAll('-', '').slice(0, 24).toUpperCase()}`,
      label_key: 'campaign.sale',
      reason_code: 'SEASONAL_SALE',
      catalog: 'OPTION_C_VAT_INCLUSIVE',
      percent: 20,
      starts_at: iso(3 * day),
      ends_at: iso(10 * day) as string | null,
      seat_cap: 40 as number | null,
      ...over,
    };
  };
  type Body = ReturnType<typeof body>;
  const terms = (b: Body) => ({
    catalog: b.catalog,
    percent: b.percent,
    starts_at: b.starts_at,
    ends_at: b.ends_at,
    seat_cap: b.seat_cap,
  });
  const approvePayload = (b: Body) => ({
    id: b.id,
    code: b.code,
    percent: b.percent,
    starts_at: b.starts_at,
    ends_at: b.ends_at,
    seat_cap: b.seat_cap,
  });
  const propose = async (
    over: Record<string, unknown> = {},
    role: 'FINANCE_ANALYST' | 'SUPER_ADMIN' = 'FINANCE_ANALYST',
  ) => {
    const b = body(over);
    const res = await h.post(role, `${base}/proposals`, b);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return b;
  };
  const decide = (
    verb: 'approve' | 'reject' | 'cancel' | 'end',
    id: string,
    payload: Record<string, unknown>,
    who: 'SUPER_ADMIN' | Caller = 'SUPER_ADMIN',
  ) => h.signed(who, 'POST', `${base}/${id}/${verb}`, `CAMPAIGN_${verb.toUpperCase()}`, payload);
  const approve = (b: Body) => decide('approve', b.id, approvePayload(b));
  const refusalOf = (res: { body: Record<string, unknown> }): string | undefined =>
    (res.body['field_errors'] as Array<{ path: string; message: string }> | undefined)?.find(
      (e) => e.path === 'refusal',
    )?.message;
  const violationsOf = (res: { body: Record<string, unknown> }): string[] =>
    ((res.body['field_errors'] as Array<{ path: string; message: string }> | undefined) ?? [])
      .filter((e) => e.path === 'violations')
      .map((e) => e.message);
  const expectRefused = (
    res: { status: number; body: Record<string, unknown> },
    status: number,
    refusal: string,
  ): void => {
    expect([res.status, refusalOf(res)], JSON.stringify(res.body)).toEqual([status, refusal]);
  };
  /** A campaign that runs now (no route can create one: a proposal starts in the future). */
  const running = (): string =>
    plantCampaign({ startsAt: "now() - interval '1 hour'", endsAt: "now() + interval '2 days'" });

  it('[RBAC] Finance, Ops Manager and Super Admin read; Finance and Super Admin propose and validate; Student Support and a Wiki editor are 403; Finance cannot even take a decision challenge', async () => {
    for (const role of ['FINANCE_ANALYST', 'OPS_MANAGER', 'SUPER_ADMIN'] as const) {
      const res = await h.get(role, base);
      expect(res.status, role).toBe(200);
      expect(AdminCampaignsResponse.parse(res.body).campaigns.map((c) => c.id)).toContain(FOUNDING_BETA_ID);
    }
    for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR'] as const) {
      expect((await h.get(role, base)).status, role).toBe(403);
      expect((await h.post(role, `${base}/proposals`, body())).status, role).toBe(403);
      expect((await h.post(role, `${base}/validate`, terms(body()))).status, role).toBe(403);
    }
    expect((await h.post('OPS_MANAGER', `${base}/proposals`, body())).status).toBe(403);
    const b = await propose();
    for (const role of ['FINANCE_ANALYST', 'OPS_MANAGER'] as const)
      for (const action of ['approve', 'reject'] as const) {
        const payload = action === 'approve' ? approvePayload(b) : { id: b.id };
        const res = await h.signed(
          role,
          'POST',
          `${base}/${b.id}/${action}`,
          `CAMPAIGN_${action.toUpperCase()}`,
          payload,
        );
        expect(res.status, `${role} ${action}`).toBe(403);
      }
    expect(campaignStatus(b.id)).toBe('PROPOSED');
    expect((await h.post('OPS_MANAGER', `${base}/${b.id}/withdraw`, {})).status).toBe(403);
  });

  it('validate: a sellable campaign has no violation and a worst margin; each rule has its own violation; nothing is stored', async () => {
    const count = (): string => q('SELECT count(*) FROM commerce.price_campaign');
    const before = count();
    const check = async (over: Record<string, unknown>) => {
      const res = await h.post('FINANCE_ANALYST', `${base}/validate`, terms(body(over)));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return CampaignValidation.parse(res.body);
    };
    const ok = await check({});
    expect(ok.violations).toEqual([]);
    expect(ok.warnings).toEqual([]);
    expect(ok.worst_margin?.bps).toBeGreaterThanOrEqual(ok.worst_margin?.floor_bps ?? Infinity);
    for (const [violation, over] of [
      ['BETA_TERMS_FIXED', { catalog: 'BETA_PRE_VAT' }],
      ['PCT_OUT_OF_RANGE', { percent: 91 }],
      ['WINDOW_REQUIRED', { ends_at: null, seat_cap: null }],
      ['WINDOW_ORDER', { ends_at: iso(2 * day) }],
      ['EFFECTIVE_TOO_SOON', { starts_at: iso(-hour) }],
    ] as const)
      expect((await check(over)).violations, violation).toContain(violation);
    expect((await check({ percent: 10 })).warnings).toEqual(['PCT_OUTSIDE_15_50', 'WORSE_THAN_BUNDLE']);
    plantCampaign({ startsAt: "now() + interval '4 days'", endsAt: "now() + interval '5 days'" });
    expect((await check({})).violations).toContain('OVERLAP');
    expect((await h.post('FINANCE_ANALYST', `${base}/validate`, { ...terms(body()), extra: 1 })).status).toBe(
      400,
    );
    expect(count(), 'only the planted row was added').toBe(String(Number(before) + 1));
  });

  it('propose: 201 once and 200 on the same id and terms; other terms under the id, or the code under another id, are ID_CONFLICT; a violation is 422 and stores nothing', async () => {
    const b = await propose();
    const again = await h.post('FINANCE_ANALYST', `${base}/proposals`, b);
    expect([again.status, again.body['created']]).toEqual([200, false]);
    expectRefused(
      await h.post('FINANCE_ANALYST', `${base}/proposals`, { ...b, percent: 21 }),
      409,
      'ID_CONFLICT',
    );
    // the same id proposed by another admin is not a replay
    expectRefused(await h.post('SUPER_ADMIN', `${base}/proposals`, b), 409, 'ID_CONFLICT');
    expectRefused(
      await h.post('FINANCE_ANALYST', `${base}/proposals`, { ...body(), code: b.code }),
      409,
      'ID_CONFLICT',
    );
    const bad = body({ ends_at: null, seat_cap: null });
    const res = await h.post('FINANCE_ANALYST', `${base}/proposals`, bad);
    expect([res.status, res.body['code'], violationsOf(res)]).toEqual([
      422,
      'VALIDATION_FAILED',
      ['WINDOW_REQUIRED'],
    ]);
    const beta = await h.post('FINANCE_ANALYST', `${base}/proposals`, body({ catalog: 'BETA_PRE_VAT' }));
    expect([beta.status, violationsOf(beta)]).toEqual([422, ['BETA_TERMS_FIXED']]);
    expect(q(`SELECT count(*) FROM commerce.price_campaign WHERE id = '${bad.id}'`)).toBe('0');
    expect(auditCountOf('CAMPAIGN_PROPOSE', b.id)).toBe(1);
    expect(auditCountOf('CAMPAIGN_PROPOSE', bad.id)).toBe(0);
  });

  it('[guardrail: no invented copy] a campaign.sale label is accepted because the pack holds all of its texts; with any one of them missing it is refused STATE and nothing is stored', async () => {
    const pack: Readonly<Record<string, boolean>> = Object.fromEntries(
      SALE_COPY_KEYS.map((k) => [k, isCopyKey(k)]),
    );
    expect(pack).toEqual({
      'campaign.sale': true,
      'campaign.sale.headline': true,
      'campaign.sale.body': true,
    });
    await propose({ label_key: 'campaign.sale' }); // `h` asks the pack as it is, like production
    for (const missing of SALE_COPY_KEYS) {
      const sale = body({ label_key: 'campaign.sale' });
      const without = await openRouteHarness({ hasCopy: (key) => key !== missing && isCopyKey(key) });
      try {
        expectRefused(await without.post('FINANCE_ANALYST', `${base}/proposals`, sale), 409, 'STATE');
      } finally {
        await without.close();
      }
      expect(q(`SELECT count(*) FROM commerce.price_campaign WHERE id = '${sale.id}'`), missing).toBe('0');
    }
  });

  it('[G8] hash parity: the SQL hash of the stored terms equals the kernel hash of the payload that is signed (null end, null cap, both present); the id-only hash too', async () => {
    for (const over of [{}, { ends_at: null }, { seat_cap: null }]) {
      const b = await propose(over);
      const stored = q(`SELECT payload_sha256 FROM commerce.price_campaign WHERE id = '${b.id}'`);
      expect(stored, JSON.stringify(over)).toBe(payloadSha256(approvePayload(b)));
      expect(q(`SELECT commerce.campaign_id_payload_sha('${b.id}')`)).toBe(payloadSha256({ id: b.id }));
      retireBackofficeCampaigns();
    }
    const at = "'2027-03-01T00:00:00.000Z'";
    expect(
      q(`SELECT commerce.campaign_payload_sha('${FOUNDING_BETA_ID}', 'X_Y', 5, ${at}, NULL, NULL)`),
    ).toBe(
      payloadSha256({
        id: FOUNDING_BETA_ID,
        code: 'X_Y',
        percent: 5,
        starts_at: '2027-03-01T00:00:00.000Z',
        ends_at: null,
        seat_cap: null,
      }),
    );
  });

  it('[R4-N1] a 36-character id that is no UUID is 404 on a campaign or price-list route, never 500 (control: a well-formed unknown id reaches the definer)', async () => {
    const prices = '/api/v1/admin/pricing';
    for (const bad of ['-'.repeat(36), 'a'.repeat(36), `${randomUUID().slice(0, 35)}-`]) {
      for (const path of [`${base}/${bad}/withdraw`, `${prices}/proposals/${bad}/withdraw`]) {
        const res = await h.post('FINANCE_ANALYST', path, {});
        expect([res.status, res.body['code']], path).toEqual([404, 'NOT_FOUND']);
      }
      for (const verb of ['approve', 'reject', 'cancel', 'end'] as const) {
        const res = await h.post('SUPER_ADMIN', `${base}/${bad}/${verb}`, { id: bad });
        expect(res.status, `${verb} ${bad}`).toBeGreaterThanOrEqual(400);
        expect(res.status, `${verb} ${bad}`).toBeLessThan(500);
      }
    }
    expectRefused(await h.post('FINANCE_ANALYST', `${base}/${randomUUID()}/withdraw`, {}), 404, 'NOT_FOUND');
  });

  it('withdraw: only the proposer, only while proposed; approve and reject after it are STATE', async () => {
    const b = await propose();
    expectRefused(await h.post('SUPER_ADMIN', `${base}/${b.id}/withdraw`, {}), 409, 'STATE');
    expect((await h.post('FINANCE_ANALYST', `${base}/${b.id}/withdraw`, {})).status).toBe(200);
    expect(campaignStatus(b.id)).toBe('WITHDRAWN');
    expectRefused(await h.post('FINANCE_ANALYST', `${base}/${b.id}/withdraw`, {}), 409, 'STATE');
    expectRefused(await approve(b), 409, 'STATE');
    expectRefused(await decide('reject', b.id, { id: b.id }), 409, 'STATE');
  });

  it('reject (step-up): a proposal is REJECTED with the challenge on record; a second decision is STATE', async () => {
    const b = await propose();
    const res = await decide('reject', b.id, { id: b.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(
      q(
        `SELECT status || ':' || (decision_challenge_sha256 IS NOT NULL) FROM commerce.price_campaign WHERE id = '${b.id}'`,
      ),
    ).toBe('REJECTED:true');
    expectRefused(await approve(b), 409, 'STATE');
    expect(auditCountOf('CAMPAIGN_REJECT', b.id)).toBe(1);
  });

  it('approve: four-eyes and the lead times; overlap; then the list shows the campaign UPCOMING with its seat count', async () => {
    const b = await propose();
    const res = await approve(b);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(campaignStatus(b.id)).toBe('SCHEDULED');
    const listed = AdminCampaignsResponse.parse((await h.get('OPS_MANAGER', base)).body).campaigns.find(
      (c) => c.id === b.id,
    );
    expect(listed).toMatchObject({ phase: 'UPCOMING', seats_taken: 0, status: 'SCHEDULED', percent: 20 });
    expectRefused(await approve(b), 409, 'STATE');

    // another proposal over the same days: the exclusion constraint answers OVERLAP (planted: the proof of a proposal would refuse it already)
    const clash = plantCampaign({
      status: 'PROPOSED',
      startsAt: `'${b.starts_at}'`,
      endsAt: `'${b.ends_at ?? ''}'`,
    });
    const row = q(
      `SELECT code || '|' || to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') || '|' || to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM commerce.price_campaign WHERE id = '${clash}'`,
    ).split('|');
    expectRefused(
      await decide('approve', clash, {
        id: clash,
        code: row[0],
        percent: 20,
        starts_at: row[1],
        ends_at: row[2],
        seat_cap: 100,
      }),
      409,
      'OVERLAP',
    );
    expect(campaignStatus(clash)).toBe('PROPOSED');

    // the Super Admin's own proposal needs 24 h; another's needs 5 minutes
    const soon = await propose({ starts_at: iso(2 * hour), ends_at: iso(3 * hour) }, 'SUPER_ADMIN');
    expectRefused(await approve(soon), 409, 'SELF_APPROVAL_TOO_SOON');
    const own = await propose({ starts_at: iso(25 * hour), ends_at: iso(26 * hour) }, 'SUPER_ADMIN');
    expect((await approve(own)).status).toBe(200);
    const tooSoon = await propose({ starts_at: iso(2 * 60_000), ends_at: iso(hour) });
    expectRefused(await approve(tooSoon), 422, 'EFFECTIVE_TOO_SOON');
  });

  it('[G8] what is signed is what is scheduled: a payload with other terms is refused at the step-up and nothing moves', async () => {
    const b = await propose();
    const tampered = await h.signed(
      'SUPER_ADMIN',
      'POST',
      `${base}/${b.id}/approve`,
      'CAMPAIGN_APPROVE',
      approvePayload(b),
      {
        ...approvePayload(b),
        percent: 50,
      },
    );
    expect(tampered.status, JSON.stringify(tampered.body)).toBe(403);
    // a correctly signed payload that is not the stored row's terms: the definer recomputes the hash and refuses
    const other = await decide('approve', b.id, { ...approvePayload(b), percent: 50 });
    expect(other.status, JSON.stringify(other.body)).toBe(403);
    expect(campaignStatus(b.id)).toBe('PROPOSED');
    expect((await approve(b)).status, 'control: the true terms').toBe(200);
  });

  it('cancel: a scheduled campaign that has not started; a running one and one starting within 60 s are STATE', async () => {
    const b = await propose();
    expectRefused(await decide('cancel', b.id, { id: b.id }), 409, 'STATE');
    expect((await approve(b)).status).toBe(200);
    const res = await decide('cancel', b.id, { id: b.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(
      q(
        `SELECT status || ':' || (closed_at IS NOT NULL) || ':' || (decided_at IS NOT NULL) FROM commerce.price_campaign WHERE id = '${b.id}'`,
      ),
    ).toBe('CANCELLED:true:true');
    const live = running();
    expectRefused(await decide('cancel', live, { id: live }), 409, 'STATE');
    retireBackofficeCampaigns();
    const imminent = plantCampaign({
      startsAt: "now() + interval '30 seconds'",
      endsAt: "now() + interval '1 day'",
    });
    expectRefused(await decide('cancel', imminent, { id: imminent }), 409, 'STATE');
  });

  it('end: only a running campaign; ended_at is the instant of the decision and the campaign stops being in force; an upcoming one is STATE', async () => {
    const b = await propose();
    expect((await approve(b)).status).toBe(200);
    expectRefused(await decide('end', b.id, { id: b.id }), 409, 'STATE');
    retireBackofficeCampaigns();
    const live = running();
    expect(q('SELECT id FROM commerce.active_campaign()')).toBe(live);
    const res = await decide('end', live, { id: live });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(
      q(
        `SELECT status || ':' || (ended_at = closed_at) || ':' || (ended_at <= now()) FROM commerce.price_campaign WHERE id = '${live}'`,
      ),
    ).toBe('ENDED:true:true');
    expect(q('SELECT count(*) FROM commerce.active_campaign()')).toBe('0');
    expectRefused(await decide('end', live, { id: live }), 409, 'STATE');
    expect(auditCountOf('CAMPAIGN_END', live)).toBe(1);
  });

  it('the Founding Beta seed: every decision but End is BETA_TERMS_FIXED; End works', async () => {
    restoreSeed();
    try {
      expectRefused(
        await h.post('FINANCE_ANALYST', `${base}/${FOUNDING_BETA_ID}/withdraw`, {}),
        409,
        'BETA_TERMS_FIXED',
      );
      for (const verb of ['reject', 'cancel'] as const)
        expectRefused(
          await decide(verb, FOUNDING_BETA_ID, { id: FOUNDING_BETA_ID }),
          409,
          'BETA_TERMS_FIXED',
        );
      expectRefused(
        await decide('approve', FOUNDING_BETA_ID, {
          id: FOUNDING_BETA_ID,
          code: 'FOUNDING_BETA',
          percent: 30,
          starts_at: '2026-01-01T00:00:00.000Z',
          ends_at: null,
          seat_cap: 50,
        }),
        409,
        'BETA_TERMS_FIXED',
      );
      const res = await decide('end', FOUNDING_BETA_ID, { id: FOUNDING_BETA_ID });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(campaignStatus(FOUNDING_BETA_ID)).toBe('ENDED');
      // the list says when and by whom it was closed; an end is no decision (the seed was never approved)
      const listed = AdminCampaignsResponse.parse((await h.get('OPS_MANAGER', base)).body).campaigns.find(
        (c) => c.id === FOUNDING_BETA_ID,
      );
      expect(listed).toMatchObject({
        status: 'ENDED',
        closed_by_admin_id: h.admin('SUPER_ADMIN').id,
        decided_at: null,
        decided_by_admin_id: null,
      });
      expect(Math.abs(Date.now() - Date.parse(listed?.closed_at ?? ''))).toBeLessThan(60_000);
    } finally {
      restoreSeed();
      setSeedAside();
    }
  });

  it('an unknown id is 404 NOT_FOUND on every decision', async () => {
    const id = randomUUID();
    expectRefused(await h.post('FINANCE_ANALYST', `${base}/${id}/withdraw`, {}), 404, 'NOT_FOUND');
    for (const verb of ['reject', 'cancel', 'end'] as const)
      expectRefused(await decide(verb, id, { id }), 404, 'NOT_FOUND');
  });

  it('[R3-STEPUP] inside the definers: no challenge, a challenge for another payload and one for another action are CAMPAIGN_STEP_UP_MISSING; the exact one passes; a role without the capability is CAMPAIGN_ROLE', async () => {
    const b = await propose();
    const admin = h.admin('SUPER_ADMIN').id;
    const call = (action: string, payloadSha: string): string => {
      const sha = payloadSha256({ n: randomUUID() });
      // one multi-statement query is one transaction: `consumed_at = now()` is this transaction's instant (a challenge is inserted unconsumed, then consumed)
      return q(`INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at)
                  VALUES ('${sha}', '${admin}', 'STEP_UP', '${action}', '${payloadSha}', now() + interval '1 minute');
                UPDATE ops.admin_webauthn_challenge SET consumed_at = now() WHERE challenge_sha256 = '${sha}';
                SELECT commerce.campaign_reject('${admin}', '${sha}', '${b.id}')`);
    };
    const refused = (work: () => unknown, message: string): void => {
      expect(work).toThrow(message);
    };
    refused(
      () => q(`SELECT commerce.campaign_reject('${admin}', '${'0'.repeat(64)}', '${b.id}')`),
      'CAMPAIGN_STEP_UP_MISSING',
    );
    refused(() => call('CAMPAIGN_REJECT', payloadSha256({ id: randomUUID() })), 'CAMPAIGN_STEP_UP_MISSING');
    refused(() => call('CAMPAIGN_CANCEL', payloadSha256({ id: b.id })), 'CAMPAIGN_STEP_UP_MISSING');
    refused(
      () =>
        q(
          `SELECT commerce.campaign_reject('${h.admin('FINANCE_ANALYST').id}', '${'0'.repeat(64)}', '${b.id}')`,
        ),
      'CAMPAIGN_ROLE',
    );
    refused(
      () => q(`SELECT commerce.campaign_admin_role('${randomUUID()}', 'CAMPAIGN_PROPOSE')`),
      'CAMPAIGN_ROLE',
    );
    refused(
      () =>
        q(
          `SELECT commerce.campaign_assert_step_up('${admin}', '${'0'.repeat(64)}', 'CAMPAIGN_END', '${'0'.repeat(64)}')`,
        ),
      'CAMPAIGN_STEP_UP_MISSING',
    );
    refused(
      () => q(`SELECT commerce.campaign_lock_row('${FOUNDING_BETA_ID}', false)`),
      'CAMPAIGN_BETA_TERMS_FIXED',
    );
    q('SELECT commerce.campaign_decision_locks()');
    expect(campaignStatus(b.id)).toBe('PROPOSED');
    call('CAMPAIGN_REJECT', payloadSha256({ id: b.id }));
    expect(campaignStatus(b.id)).toBe('REJECTED');
  });

  it('[R3-STEPUP] every definer called directly: a role without the capability is CAMPAIGN_ROLE; approve and cancel without a step-up are CAMPAIGN_STEP_UP_MISSING; end before the start is CAMPAIGN_STATE', async () => {
    const b = await propose();
    const ops = h.admin('OPS_MANAGER').id;
    const admin = h.admin('SUPER_ADMIN').id;
    const none = '0'.repeat(64);
    const refused = (statement: string, message: string): void => {
      expect(() => q(statement)).toThrow(message);
    };
    refused(
      `SELECT commerce.campaign_propose('${ops}', '${randomUUID()}', 'DIRECT_CALL', 'campaign.founding_beta', 'OPTION_C_VAT_INCLUSIVE', 20, now() + interval '3 days', NULL, 5, 'direct call')`,
      'CAMPAIGN_ROLE',
    );
    refused(`SELECT commerce.campaign_withdraw('${ops}', '${b.id}')`, 'CAMPAIGN_ROLE');
    refused(`SELECT commerce.campaign_approve('${ops}', '${none}', '${b.id}')`, 'CAMPAIGN_ROLE');
    refused(`SELECT commerce.campaign_cancel('${ops}', '${none}', '${b.id}')`, 'CAMPAIGN_ROLE');
    refused(`SELECT commerce.campaign_end('${ops}', '${none}', '${b.id}')`, 'CAMPAIGN_ROLE');
    expect(campaignStatus(b.id)).toBe('PROPOSED');
    expect((await approve(b)).status).toBe(200);
    refused(`SELECT commerce.campaign_cancel('${admin}', '${none}', '${b.id}')`, 'CAMPAIGN_STEP_UP_MISSING');
    refused(`SELECT commerce.campaign_end('${admin}', '${none}', '${b.id}')`, 'CAMPAIGN_STATE');
    expect(campaignStatus(b.id)).toBe('SCHEDULED');
  });

  it('the row guard: a decision without who and when, a close without its challenge, a future end and a cancelled seed are refused even to the table owner', async () => {
    const b = await propose();
    const refused = (statement: string, message: string): void => {
      expect(() => adminSql(statement)).toThrow(message);
    };
    refused(
      `UPDATE commerce.price_campaign SET status = 'SCHEDULED' WHERE id = '${b.id}'`,
      'PRICE_CAMPAIGN_DECISION_INCOMPLETE',
    );
    refused(
      `UPDATE commerce.price_campaign SET status = 'REJECTED' WHERE id = '${b.id}'`,
      'PRICE_CAMPAIGN_DECISION_INCOMPLETE',
    );
    expect((await approve(b)).status).toBe(200);
    refused(
      `UPDATE commerce.price_campaign SET status = 'CANCELLED' WHERE id = '${b.id}'`,
      'PRICE_CAMPAIGN_DECISION_INCOMPLETE',
    );
    const admin = h.admin('SUPER_ADMIN').id;
    refused(
      `UPDATE commerce.price_campaign SET status = 'ENDED', ended_at = now() + interval '30 days', closed_by_admin_id = '${admin}', closed_at = now(), close_challenge_sha256 = repeat('a', 64) WHERE id = '${b.id}'`,
      'PRICE_CAMPAIGN_ENDED_AT',
    );
    expect(campaignStatus(b.id)).toBe('SCHEDULED');
    retireBackofficeCampaigns(); // the seed is open-ended: nothing else may occupy the calendar while it is back
    restoreSeed();
    try {
      refused(
        `UPDATE commerce.price_campaign SET status = 'CANCELLED', closed_by_admin_id = '${admin}', closed_at = now(), close_challenge_sha256 = repeat('a', 64) WHERE id = '${FOUNDING_BETA_ID}'`,
        'CAMPAIGN_BETA_TERMS_FIXED',
      );
    } finally {
      setSeedAside();
    }
  });

  it('[L10] the decisions cannot be given to another role, even by the migrator', () => {
    expect(() =>
      adminSql(
        `SET ROLE migrator; UPDATE ops.role_permission SET ceiling = '{FINANCE_ANALYST,SUPER_ADMIN}' WHERE capability = 'CAMPAIGN_APPROVE'`,
      ),
    ).toThrow(/ROLE_PERMISSION_SHAPE_IMMUTABLE|chk_rp_lock_campaign_decision/);
    expect(() =>
      adminSql(
        `INSERT INTO ops.role_permission (capability, kind, roles, default_roles, ceiling) VALUES ('CAMPAIGN_APPROVE', 'STEP_UP_ACTION', '{SUPER_ADMIN}', '{SUPER_ADMIN}', '{SUPER_ADMIN}')`,
      ),
    ).toThrow(/duplicate key/);
  });

  it('[db:verify] the 0037 assertions hold on this database, and the 0037 down is refused while a back-office campaign exists (the preflight, counts only)', async () => {
    const query = (statement: string): string => adminSql(statement);
    // the assertion is about the whole shared database, and earlier files leave more seed seats taken than its cap (they raise it for
    // their own orders and put it back): give the seed room for what is already there
    const restoreCap = openSeatHeadroom(1);
    try {
      expect(() => assertT8Campaigns(query)).not.toThrow();
    } finally {
      restoreCap();
    }
    const b = await propose();
    const psql = (_database: string, statement: string): string => adminSql(statement);
    const hit = runPreflight(psql, 'it', '2026121900037');
    expect(hit?.code).toBe('ROLLBACK_PREFLIGHT_0037_CAMPAIGN_STATE_EXISTS');
    expect(hit?.detail).toMatch(/BACKOFFICE_CAMPAIGNS=\d+/);
    expect(hit?.detail, 'counts only').not.toContain(b.id);
  });
});
