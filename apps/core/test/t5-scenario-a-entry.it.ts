import { toUuid } from '../src/durable/durable-types.js';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as ScenarioADomain from '../src/modules/commerce/domain/scenario-a.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/** Control switch (H-1): the state CAS of `enterScenarioA` is removed, as a hand-written UPDATE without a WHERE would be. */
const casOff = vi.hoisted(() => ({ on: false }));
vi.mock('../src/modules/commerce/domain/scenario-a.js', async (importOriginal) => {
  const real = await importOriginal<typeof ScenarioADomain>();
  return {
    ...real,
    scenarioAStaleReason: (...a: Parameters<typeof real.scenarioAStaleReason>) =>
      casOff.on ? undefined : real.scenarioAStaleReason(...a),
    // the replay answer (MEDIUM-1) is part of the same guard: a hand-written UPDATE has neither
    scenarioAAlreadyEntered: (...a: Parameters<typeof real.scenarioAAlreadyEntered>) =>
      casOff.on ? false : real.scenarioAAlreadyEntered(...a),
  };
});

/**
 * [T5-G3][TECH_CONSULT-10 H-1][ENG-T5 4.1][M4][M11] `IneligibilityPort.enterScenarioA`: the WF-02 -> money transition owns its
 * transaction and a state CAS under L4 + L5. A pre-prefill swap and an INELIGIBLE verdict race for the same application; the
 * loser changes nothing. A replayed or duplicated step never resurrects a settled item (no second Scenario A choice).
 */
describe('[T5-G3][H-1] enterScenarioA: CAS, replay and the swap race', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      FOUNDING_BETA_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    casOff.on = false;
    await h?.close();
  });
  const db = () => h.runtime.db;

  const itemOf = (id: string) =>
    db().selectFrom('commerce.order_item').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const appById = (id: string) =>
    db().selectFrom('apps.application').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const timersOf = (itemId: string) =>
    db()
      .selectFrom('apps.due_timer')
      .select('id')
      .where('kind', '=', 'SCENARIO_A_REMINDER_48H')
      .where('target_id', '=', itemId)
      .execute();
  const swapCall = (s: Session, appId: string) =>
    call(h, 'POST', `/api/v1/applications/${appId}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: cat.t3b.program_id, admission_season: cat.t3b.admission_season },
    });
  const choose = (s: Session, orderId: string, itemId: string, choice: 'SWAP_CREDIT' | 'CARD_REFUND') =>
    call(h, 'POST', `/api/v1/orders/${orderId}/items/${itemId}/scenario-a-choice`, {
      token: s.accessToken,
      idem: true,
      body: { choice },
    });

  /** A student with [T3, T2] paid, T3 -> T3b (equal tier, EUR 0) is the swap that races the verdict. */
  const student = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    await c.eligible(s.applicantId, [cat.t3b]);
    const app = await db()
      .selectFrom('apps.application')
      .selectAll()
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    return { s, orderId: placed.orderId, app, item: await itemOf(app.order_item_id) };
  };

  /** Both states of one lineage at once: its old item credited-ineligible with a choice AND a live successor application. */
  const doubleState = async (s: Session, oldItemId: string): Promise<boolean> => {
    const old = await itemOf(oldItemId);
    const successor = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t3b.program_id)
      .where('status', '=', 'PAID_RESOLVING_REQ')
      .executeTakeFirst();
    return (
      old.item_status === 'CREDITED_INELIGIBLE' && old.scenario_a_choice_pending && successor !== undefined
    );
  };

  it('swap first, verdict second: STALE(APP_NOT_RESOLVING), nothing written, no timer; the swap result stands', async () => {
    const { s, app, item } = await student('h1-swap-first');
    const sw = await swapCall(s, app.id);
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);
    const out = await c.enterIneligible(app.id);
    expect(out).toEqual({ kind: 'STALE', reason: 'APP_NOT_RESOLVING' });
    expect(await itemOf(item.id)).toMatchObject({
      item_status: 'SWAPPED_PRE_PREFILL',
      scenario_a_choice_pending: false,
    });
    expect((await appById(app.id)).status).toBe('SWAPPED_CLOSED');
    expect(await timersOf(item.id)).toEqual([]);
    expect(await doubleState(s, item.id)).toBe(false);
  });

  it('verdict first, swap second: the swap is refused and changes nothing; the item waits for the choice', async () => {
    const { s, orderId, app, item } = await student('h1-verdict-first');
    expect((await c.enterIneligible(app.id)).kind).toBe('CHOICE_PENDING');
    const sw = await swapCall(s, app.id);
    expect(sw.status).not.toBe(200);
    expect(await itemOf(item.id)).toMatchObject({
      item_status: 'CREDITED_INELIGIBLE',
      scenario_a_choice_pending: true,
    });
    expect((await appById(app.id)).status).toBe('CANCELLED_INELIGIBLE');
    const items = await db()
      .selectFrom('commerce.order_item')
      .select('id')
      .where('order_id', '=', orderId)
      .execute();
    expect(items).toHaveLength(2); // no replacement item
    expect(await timersOf(item.id)).toHaveLength(1);
  });

  it('swap || verdict, 6 interleavings: exactly one wins, the lineage is never SWAPPED_PRE_PREFILL and CREDITED_INELIGIBLE at once', async () => {
    const seen = new Set<string>();
    for (const [i, verdictDelayMs] of [0, 10, 30, 70, 140, 250].entries()) {
      const { s, app, item } = await student(`h1-race-${i}`);
      const [sw, out] = await Promise.all([
        swapCall(s, app.id),
        new Promise((r) => setTimeout(r, verdictDelayMs)).then(() => c.enterIneligible(app.id)),
      ]);
      const swapWon = sw.status === 200;
      const verdictWon = out.kind === 'CHOICE_PENDING';
      expect(swapWon !== verdictWon, `swap ${sw.status}, verdict ${out.kind}`).toBe(true);
      expect(await doubleState(s, item.id)).toBe(false);
      const fresh = await itemOf(item.id);
      if (swapWon) {
        expect(out).toMatchObject({ kind: 'STALE' });
        expect(fresh).toMatchObject({ item_status: 'SWAPPED_PRE_PREFILL', scenario_a_choice_pending: false });
        expect(await timersOf(item.id)).toEqual([]);
      } else {
        expect(fresh).toMatchObject({ item_status: 'CREDITED_INELIGIBLE', scenario_a_choice_pending: true });
        expect(await timersOf(item.id)).toHaveLength(1);
      }
      seen.add(swapWon ? 'SWAP' : 'VERDICT');
    }
    // The proof is not that both outcomes occur (timing decides that and is not asserted): it is that for EVERY
    // interleaving the L4/L5 serialisation + state CAS yields exactly one winner and no double state (asserted per
    // iteration above), and the CAS-off control below shows the same race WOULD double-book without it.
    expect(seen.size).toBeGreaterThan(0);
  }, 240_000);

  it('control: with the state CAS removed, a verdict that arrives after a swap double-books the lineage (credited AND swapped)', async () => {
    const { s, app, item } = await student('h1-control');
    casOff.on = true;
    try {
      expect((await swapCall(s, app.id)).status).toBe(200);
      const out = await c.enterIneligible(app.id);
      expect(out.kind).toBe('CHOICE_PENDING'); // the verdict wrongly lands on a swapped application
    } finally {
      casOff.on = false;
    }
    expect(await doubleState(s, item.id)).toBe(true);
    expect(await timersOf(item.id)).toHaveLength(1);
  });

  it('replay: the same verdict twice is one transition (second = ALREADY_ENTERED, one timer); after a completed CARD_REFUND it changes nothing and no second choice exists', async () => {
    const { s, orderId, app, item } = await student('h1-replay');
    expect((await c.enterIneligible(app.id)).kind).toBe('CHOICE_PENDING');
    expect(await c.enterIneligible(app.id)).toEqual({
      kind: 'ALREADY_ENTERED',
      itemId: item.id,
      zeroCash: false,
    });
    expect(await timersOf(item.id)).toHaveLength(1);

    const refunds0 = c.fake().refunds.length;
    const choice = await choose(s, orderId, item.id, 'CARD_REFUND');
    expect(choice.status, JSON.stringify(choice.body)).toBe(200);
    await c.approveRefunds();
    await c.makeDue();
    await c.settle();
    const done = await itemOf(item.id);
    expect(done).toMatchObject({ item_status: 'REFUNDED', scenario_a_choice_pending: false });
    const refundsAfter = c.fake().refunds.length;
    expect(refundsAfter).toBeGreaterThan(refunds0);
    const creditsBefore = (await c.heads(s.applicantId)).length;

    // the replayed WF-02 step: the verdict was entered before, whatever the item became since
    expect(await c.enterIneligible(app.id)).toEqual({
      kind: 'ALREADY_ENTERED',
      itemId: item.id,
      zeroCash: false,
    });
    expect(await itemOf(item.id)).toEqual(done);
    expect((await appById(app.id)).status).toBe('CANCELLED_INELIGIBLE');
    expect((await choose(s, orderId, item.id, 'SWAP_CREDIT')).status).toBe(409); // no second choice
    expect(c.fake().refunds.length).toBe(refundsAfter);
    expect((await c.heads(s.applicantId)).length).toBe(creditsBefore);
  });

  it('control: with the CAS and the replay guard removed the replay after a completed CARD_REFUND resurrects the settled item and its choice (the double payout)', async () => {
    const { s, orderId, app, item } = await student('h1-replay-control');
    expect((await c.enterIneligible(app.id)).kind).toBe('CHOICE_PENDING');
    expect((await choose(s, orderId, item.id, 'CARD_REFUND')).status).toBe(200);
    await c.approveRefunds();
    await c.makeDue();
    await c.settle();
    expect((await itemOf(item.id)).item_status).toBe('REFUNDED');
    casOff.on = true;
    try {
      await c.enterIneligible(app.id);
    } finally {
      casOff.on = false;
    }
    expect(await itemOf(item.id)).toMatchObject({
      item_status: 'CREDITED_INELIGIBLE',
      scenario_a_choice_pending: true,
    });
  });

  it('typed results: OPS_REVIEW_REQ is still resolving; a drifted profile version, a settled item and an unknown application change nothing', async () => {
    const drift = await student('h1-drift');
    expect(await c.enterIneligible(drift.app.id, 999)).toEqual({ kind: 'STALE', reason: 'PROFILE_DRIFT' });
    expect((await appById(drift.app.id)).status).toBe('PAID_RESOLVING_REQ');
    expect(await itemOf(drift.item.id)).toMatchObject({
      item_status: 'ACTIVE',
      scenario_a_choice_pending: false,
    });

    await sql`UPDATE commerce.order_item SET item_status = 'REFUNDED' WHERE id = ${drift.item.id}::uuid`.execute(
      db(),
    );
    expect(await c.enterIneligible(drift.app.id)).toEqual({ kind: 'STALE', reason: 'ITEM_NOT_ACTIVE' });
    expect((await appById(drift.app.id)).status).toBe('PAID_RESOLVING_REQ');

    const ops = await student('h1-ops');
    await sql`UPDATE apps.application SET status = 'OPS_REVIEW_REQ' WHERE id = ${ops.app.id}::uuid`.execute(
      db(),
    );
    expect((await c.enterIneligible(ops.app.id)).kind).toBe('CHOICE_PENDING');

    expect(
      await h.runtime.commerce.ineligibility.enterScenarioA({
        applicationId: toUuid(randomUUID()),
        expectedProfileVersion: 1,
      }),
    ).toEqual({ kind: 'NOT_FOUND' });
  });
});
