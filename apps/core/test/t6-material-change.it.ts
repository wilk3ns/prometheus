import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { copyText, LOCALES } from '@prometheus/copy';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import {
  seedBlueprintCatalog,
  seedBuyerProfile,
  waitFor,
  type BlueprintCatalog,
} from './support/blueprint-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';

/**
 * [T6-M-A3b][HUMAN-2][FO-T6-4][architect ruling 1] the material-change check at the WF-02 verdict, on the REAL durable runtime: the item froze
 * what the buyer was shown at checkout (Wiki tuition, language, the buyer's own budget, the spec version); the verified Wiki of the day WF-02
 * runs is compared with it. WF-02 is held while the Wiki moves (the curator is the only writer), then released by the restart sweep.
 *  - a language change or a MATERIAL tuition rise diverts to Scenario A with its verbatim COPY-U1 reason: a refund REQUEST, never a refund;
 *  - a MINOR tuition move admits the application and tells the applicant (`msg.uni_update`);
 *  - no baseline (an item that predates it) or no tuition fact: admitted, ONE P2 ticket, no automatic outcome.
 */
describe('[T6-M-A3b][HUMAN-2] material change after payment', () => {
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  let startedAt = '';
  beforeAll(async () => {
    startedAt = fileClock();
    h = await openHarness(
      { PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' },
      undefined,
      {
        blueprint: 'REAL',
        blueprintTuning: {
          pollMs: 200,
          stallAfterMs: 25_000,
          maxReRequests: 2,
          consolidateAfterMs: 180_000,
          cacheTtlSeconds: 60,
          stepRetry: { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
          noticeRetry: { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
        },
      },
    );
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    if (startedAt !== '') retireStateSince(startedAt);
    await h?.close();
  });
  const db = () => h.runtime.db;
  const seed = (tag: string) => seedBlueprintCatalog(`${tag}${randomUUID().slice(0, 4)}`);

  const writer = async (work: (w: Database) => Promise<void>): Promise<void> => {
    const w = await connectAs('wiki_writer', itConnection('wiki_writer'));
    try {
      await work(w);
    } finally {
      await w.destroy();
    }
  };
  /** What the curator does when it re-verifies a node: the facts change and the node version moves. */
  const curate = (cat: BlueprintCatalog, o: { tuition?: number; language?: string }) =>
    writer(async (w) => {
      if (o.language !== undefined)
        await w
          .updateTable('wiki.program')
          .set({ instruction_language: o.language })
          .where('id', '=', cat.item.program_id)
          .execute();
      await w
        .updateTable('wiki.program_season_spec')
        .set({
          ...(o.tuition === undefined ? {} : { tuition_annual_eur: o.tuition }),
          version: sql<number>`version + 1`,
        })
        .where('id', '=', cat.specId)
        .execute();
    });

  /** Pays an order of `cat` + a filler with WF-02 WITHHELD, lets the curator move the Wiki, then releases WF-02 and waits for its verdict. */
  const released = async (
    tag: string,
    move: (cat: BlueprintCatalog) => Promise<void>,
    preRelease?: (appId: string) => void,
  ) => {
    const cat = await seed(tag);
    const filler = await seed('fil');
    const s: Session = await c.buyer(tag);
    await seedBuyerProfile(h, s.applicantId);
    const refundsBefore = c.fake().refunds.length; // the snapshot precedes the order: nothing the flow does may hide behind it
    const start = vi.spyOn(h.runtime.commerce.blueprint, 'start').mockResolvedValue();
    let placed;
    try {
      placed = await c.placeOrder(s, [cat.item, filler.item]);
      expect(await c.payStatus(placed.intentId)).toBe('PAID');
    } finally {
      start.mockRestore();
    }
    const app = await db()
      .selectFrom('apps.application')
      .selectAll()
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.item.program_id)
      .executeTakeFirstOrThrow();
    const item = await db()
      .selectFrom('commerce.order_item')
      .selectAll()
      .where('id', '=', app.order_item_id)
      .executeTakeFirstOrThrow();
    await move(cat);
    preRelease?.(app.id);
    await sql`UPDATE apps.application SET created_at = now() - interval '5 minutes' WHERE applicant_id = ${s.applicantId}::uuid`.execute(
      db(),
    );
    await h.runtime.commerce.apps.restartSweep();
    const after = await waitFor(
      'the verdict of WF-02',
      async () => {
        const row = await db()
          .selectFrom('apps.application')
          .selectAll()
          .where('id', '=', app.id)
          .executeTakeFirstOrThrow();
        return row.status === 'PAID_RESOLVING_REQ' ? undefined : row;
      },
      30_000,
    );
    return { s, cat, app: after, item, orderId: placed.orderId, refundsBefore };
  };
  const itemRow = (id: string) =>
    db().selectFrom('commerce.order_item').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const tickets = (key: string) =>
    db()
      .selectFrom('ops.discrepancy_ticket')
      .select(['priority', 'category', 'status', 'summary_struct'])
      .where('dedupe_key', '=', key)
      .execute();
  const outbox = (applicantId: string, template: string) =>
    db()
      .selectFrom('msg.outbox')
      .select(['template_key', 'payload_json'])
      .where('applicant_id', '=', applicantId)
      .where('template_key', '=', template)
      .execute();
  const eventually = async <T>(what: string, read: () => Promise<T[]>): Promise<T[]> =>
    waitFor(
      what,
      async () => {
        const rows = await read();
        return rows.length > 0 ? rows : undefined;
      },
      20_000,
    );

  it('[checkout] the item froze the Wiki facts, the language and the BUYER budget (all four columns), and a frozen baseline cannot be edited (23514)', async () => {
    const r = await released('base', () => Promise.resolve());
    expect(r.item).toMatchObject({
      baseline_tuition_annual_eur: 4000,
      baseline_instruction_language: 'en',
      baseline_annual_budget_eur: 9000, // seedBuyerProfile: the buyer's own figure
      baseline_spec_version: 1,
    });
    expect(() =>
      adminSql(`UPDATE commerce.order_item SET baseline_tuition_annual_eur = 1 WHERE id = '${r.item.id}'`),
    ).toThrow(/ORDER_ITEM_BASELINE_IMMUTABLE|23514/);
    expect((await itemRow(r.item.id)).baseline_tuition_annual_eur).toBe(4000);
    // NONE: nothing moved -> admitted, no ticket, no update notice (control of every case below)
    expect(r.app.status).toBe('COLLECTING_DOCS');
    expect(await tickets(`material-baseline-missing:${r.app.id}`)).toEqual([]);
    expect(await outbox(r.s.applicantId, 'msg.uni_update')).toEqual([]);
  }, 120_000);

  it('[language] the verified language of instruction differs: the application is CANCELLED_INELIGIBLE, the item CREDITED_INELIGIBLE with the choice pending, the notice carries the verbatim COPY-U1 reason', async () => {
    const r = await released('lang', (cat) => curate(cat, { language: 'de' }));
    expect(r.app.status).toBe('CANCELLED_INELIGIBLE');
    expect(await itemRow(r.item.id)).toMatchObject({
      item_status: 'CREDITED_INELIGIBLE',
      scenario_a_choice_pending: true,
    });
    const [mail] = await eventually('the Scenario A notice', () =>
      outbox(r.s.applicantId, 'notice.scenario_a'),
    );
    const reason = (mail?.payload_json as { reason?: string }).reason ?? '';
    expect(LOCALES.map((l) => copyText(l, 'scenario_a.reason.instruction_language_changed'))).toContain(
      reason,
    );
  }, 120_000);

  it('[tuition] a MATERIAL rise (over the buyer budget) diverts with its verbatim reason; a rise that stays under budget and under the thresholds is MINOR: admitted and told (control)', async () => {
    const material = await released('tmat', (cat) => curate(cat, { tuition: 9500 })); // 4000 -> 9500: +137 %, over the 9000 budget
    expect(material.app.status).toBe('CANCELLED_INELIGIBLE');
    expect(await itemRow(material.item.id)).toMatchObject({
      item_status: 'CREDITED_INELIGIBLE',
      scenario_a_choice_pending: true,
    });
    const [mail] = await eventually('the Scenario A notice', () =>
      outbox(material.s.applicantId, 'notice.scenario_a'),
    );
    expect(LOCALES.map((l) => copyText(l, 'scenario_a.reason.material_tuition_increase'))).toContain(
      (mail?.payload_json as { reason?: string }).reason ?? '',
    );

    const minor = await released('tmin', (cat) => curate(cat, { tuition: 4100 })); // +EUR 100, +2.5 %, under budget
    expect(minor.app.status).toBe('COLLECTING_DOCS');
    expect((await itemRow(minor.item.id)).item_status).toBe('ACTIVE');
    const [note] = await eventually('the update notice', () => outbox(minor.s.applicantId, 'msg.uni_update'));
    expect((note?.payload_json as { summary?: string }).summary).toContain('4000');
    expect((note?.payload_json as { summary?: string }).summary).toContain('4100');
  }, 180_000);

  it('[no baseline] an item with no frozen baseline is ADMITTED with ONE P2 MATERIAL_CHANGE_BASELINE_MISSING (ids only): no automatic outcome, even when the Wiki language moved', async () => {
    const r = await released(
      'nobase',
      (cat) => curate(cat, { language: 'de' }),
      (appId) =>
        adminSql(
          `SET session_replication_role = replica; UPDATE commerce.order_item SET baseline_tuition_annual_eur = NULL, baseline_instruction_language = NULL, baseline_annual_budget_eur = NULL, baseline_spec_version = NULL WHERE id = (SELECT order_item_id FROM apps.application WHERE id = '${appId}')`,
        ),
    );
    expect(r.app.status).toBe('COLLECTING_DOCS');
    expect((await itemRow(r.item.id)).item_status).toBe('ACTIVE');
    const found = await tickets(`material-baseline-missing:${r.app.id}`);
    expect(found).toMatchObject([
      {
        priority: 'P2',
        category: 'MATERIAL_CHANGE_BASELINE_MISSING',
        status: 'OPEN',
        summary_struct: { applicationId: r.app.id, reason: 'BASELINE_MISSING' },
      },
    ]);
    expect(Object.keys(found[0]?.summary_struct as object).sort()).toEqual(['applicationId', 'reason']);
    expect(await outbox(r.s.applicantId, 'notice.scenario_a')).toEqual([]);
  }, 120_000);

  it('[FO-T6-1] the material path opens a PENDING_APPROVAL request and makes ZERO Stripe refund calls until a staff approval (control: the approval makes the calls)', async () => {
    const r = await released('refund', (cat) => curate(cat, { language: 'de' }));
    expect(r.app.status).toBe('CANCELLED_INELIGIBLE');
    const before = r.refundsBefore;
    const choice = await call(h, 'POST', `/api/v1/orders/${r.orderId}/items/${r.item.id}/scenario-a-choice`, {
      token: r.s.accessToken,
      idem: true,
      body: { choice: 'CARD_REFUND' },
    });
    expect(choice.status, JSON.stringify(choice.body)).toBe(200);
    const [request] = await db()
      .selectFrom('commerce.refund_approval_request')
      .select(['id', 'status', 'category'])
      .where('order_item_id', '=', r.item.id)
      .execute();
    expect(request).toMatchObject({ status: 'PENDING_APPROVAL', category: 'SCENARIO_A_BUYER' });
    await c.makeDue();
    await c.settle();
    await c.timeTravel(24 * 15);
    expect(c.fake().refunds.length).toBe(before); // 0 Stripe refund calls: the system never releases cash
    const legs = await db()
      .selectFrom('commerce.settlement_obligation')
      .select(['status', 'released_at'])
      .where('refund_approval_request_id', '=', request?.id ?? randomUUID())
      .execute();
    expect(legs.length).toBeGreaterThan(0);
    expect(legs.every((l) => l.status === 'AWAITING_APPROVAL' && l.released_at === null)).toBe(true);
    await c.approveRefunds(); // CONTROL: only the approval moves money
    expect(c.fake().refunds.length).toBeGreaterThan(before);
  }, 180_000);
});
