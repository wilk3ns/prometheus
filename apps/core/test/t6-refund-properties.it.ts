import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { adminSql } from '@prometheus/db/testing';
import { call, openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { approvePendingRefunds } from './support/refund-approval.js';
import { CLOSED_STATUSES } from '../src/modules/apps/index.js';

/**
 * [T6-M-A3b][TC-20 2.10 t14][MA3A-C1 fast-check] EXIT GATE of the refund-approval gate: a random interleaving of the operations that move
 * money, over 1 to 3 orders, never breaks the invariants.
 *
 *   operations: T-SCEN CARD_REFUND, T-SCEN SWAP_CREDIT, CLI approve, driver tick, a dispute landing on the lineage, the 14-day timer
 *   invariants (checked after EVERY run, on the real database):
 *     I1 credit conservation: for a chosen item, SCENARIO_A swap credit + every refund leg == E - Pb (nothing minted, nothing lost)
 *     I2 per PaymentIntent, the refunds the vendor accepted never exceed what the order captured
 *     I3 no refund leg leaves AWAITING_APPROVAL without an APPROVED request
 *     I4 `createRefund` is only called for a RELEASED leg
 *     I5 each leg is released at most once and reaches the vendor at most once (one idempotency key per leg)
 *
 *     I6 (architect ruling 7): an item in a refund state (REFUND_PENDING / REFUNDED) always belongs to a CLOSED application
 *
 * The run count and the seed are logged: the seed defaults to the pinned 20261208 (`FC_SEED` overrides it; a failing run is reproduced with
 * `FC_SEED=<seed>`), `FC_RUNS` changes the count (the gate is >= 200). CONTROLS (each fails a checker on purpose, so the checker can see a
 * violation): I3 by a leg hand-written PENDING and released under a request nobody approved; I4 by injecting a vendor refund of an
 * unreleased leg (the checker is sensitive; the driver itself is not mutated); I6 by an item moved to REFUNDED under a live application.
 * Deviation (architect-accepted, MA3B-C1): the ADMIN approval path and the R5 paid-commit refund are not in the operation set (they need
 * WebAuthn / failed-order fixtures that cost seconds per run); the ADMIN-vs-CLI differential IT (`t6-refund-differential.it.ts`) proves the
 * two release doors leave identical request and leg states; ADMIN joins t14 in M-C2.
 */
/**
 * I3 / I6 as SQL over named relations, so the controls can run the SAME statements over scratch (temporary) tables: a refund table is never
 * loosened by a test (`fitness/t6-refund-gate.test.ts`), and the database refuses a refund leg with no request anyway.
 */
const i3Sql = (
  obligation = 'commerce.settlement_obligation',
  request = 'commerce.refund_approval_request',
): string =>
  `SELECT count(*) FROM ${obligation} so
    WHERE so.kind IN ('FULL_REFUND','PARTIAL_REFUND') AND so.status <> 'AWAITING_APPROVAL'
      AND NOT EXISTS (SELECT 1 FROM ${request} r WHERE r.id = so.refund_approval_request_id AND r.status = 'APPROVED')`;
const i6Sql = (
  itemIds: readonly string[],
  item = 'commerce.order_item',
  application = 'apps.application',
): string =>
  `SELECT count(*) FROM ${item} i JOIN ${application} a ON a.order_item_id = i.id
    WHERE i.id IN (${itemIds.map((i) => `'${i}'`).join(',')}) AND i.item_status IN ('REFUND_PENDING', 'REFUNDED')
      AND NOT (a.status = ANY (ARRAY[${[...CLOSED_STATUSES].map((x) => `'${x}'`).join(',')}]))`;

const RUNS = Number(process.env['FC_RUNS'] ?? 200); // the gate is 200; only a local debug run lowers it
const SEED = Number(process.env['FC_SEED'] ?? 20_261_208);

type Op =
  | { kind: 'CARD'; order: number }
  | { kind: 'SWAP'; order: number }
  | { kind: 'APPROVE' }
  | { kind: 'DRIVE' }
  | { kind: 'DISPUTE'; order: number }
  | { kind: 'TIMER_14D' };

const opArb = (orders: number): fc.Arbitrary<Op> =>
  fc.oneof(
    fc.record({ kind: fc.constant('CARD' as const), order: fc.nat(orders - 1) }),
    fc.record({ kind: fc.constant('SWAP' as const), order: fc.nat(orders - 1) }),
    fc.record({ kind: fc.constant('APPROVE' as const) }),
    fc.record({ kind: fc.constant('DRIVE' as const) }),
    fc.record({ kind: fc.constant('DISPUTE' as const), order: fc.nat(orders - 1) }),
    fc.record({ kind: fc.constant('TIMER_14D' as const) }),
  );

describe('[T6-M-A3b][t14] refund approval: fast-check exit gate', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  let startedAt = '';
  beforeAll(async () => {
    startedAt = fileClock();
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      FOUNDING_BETA_ENABLED: 'false',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    if (startedAt !== '') retireStateSince(startedAt); // this file's tickets, timers and queued blob erasures must not reach the next file
    await h?.close();
  });
  const db = () => h.runtime.db;

  interface Fixture {
    readonly orderId: string;
    readonly intentId: string;
    readonly itemId: string;
    readonly token: string;
  }
  const provision = async (tag: string): Promise<Fixture> => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const app = await db()
      .selectFrom('apps.application')
      .select(['id', 'order_item_id'])
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    expect((await c.enterIneligible(app.id)).kind).toBe('CHOICE_PENDING');
    return {
      orderId: placed.orderId,
      intentId: placed.intentId,
      itemId: app.order_item_id,
      token: s.accessToken,
    };
  };

  const apply = async (fx: readonly Fixture[], op: Op): Promise<void> => {
    switch (op.kind) {
      case 'CARD':
      case 'SWAP': {
        const f = fx[op.order] as Fixture;
        await call(h, 'POST', `/api/v1/orders/${f.orderId}/items/${f.itemId}/scenario-a-choice`, {
          token: f.token,
          idem: true,
          body: { choice: op.kind === 'CARD' ? 'CARD_REFUND' : 'SWAP_CREDIT' },
        });
        return;
      }
      case 'APPROVE':
        approvePendingRefunds();
        return;
      case 'DRIVE':
        await c.makeDue();
        await c.settle();
        return;
      case 'DISPUTE': {
        const f = fx[op.order] as Fixture;
        const id = randomUUID();
        await sql`INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, reason_code, status, dispute_status)
          VALUES (${id}::uuid, ${`dispute:${id}`}, 'DISPUTE', ${f.orderId}::uuid, ${f.intentId}, 'T14', 'SUCCEEDED', 'needs_response')`.execute(
          db(),
        );
        return;
      }
      case 'TIMER_14D':
        await c.timeTravel(15 * 24);
        return;
    }
  };

  /** The invariants of one run; every violation is a readable string. */
  const violations = async (fx: readonly Fixture[], refundsBefore: number): Promise<string[]> => {
    const out: string[] = [];
    const items = fx.map((f) => f.itemId);
    const orderIds = fx.map((f) => f.orderId);
    // I1 conservation, per chosen item
    for (const f of fx) {
      const it = await db()
        .selectFrom('commerce.order_item')
        .selectAll()
        .where('id', '=', f.itemId)
        .executeTakeFirstOrThrow();
      if (it.item_status === 'CREDITED_INELIGIBLE') continue;
      const swap = await db()
        .selectFrom('commerce.credit_ledger')
        .select(sql<string>`coalesce(sum(amount_eur_cents), 0)::text`.as('n'))
        .where('order_item_id', '=', f.itemId)
        .where('credit_type', '=', 'SWAP_CREDIT')
        .where('reason_code', '=', 'SCENARIO_A')
        .executeTakeFirstOrThrow();
      const legs = await db()
        .selectFrom('commerce.settlement_obligation')
        .select(sql<string>`coalesce(sum(amount_eur_cents), 0)::text`.as('n'))
        .where('order_item_id', '=', f.itemId)
        .where('kind', 'in', ['PARTIAL_REFUND', 'FULL_REFUND'])
        .executeTakeFirstOrThrow();
      const cash = BigInt(it.entitled_value_eur_cents) - BigInt(it.promo_credit_backed_eur_cents);
      if (BigInt(swap.n) + BigInt(legs.n) !== cash)
        out.push(`I1 item ${f.itemId}: swap ${swap.n} + legs ${legs.n} != cash ${cash}`);
    }
    // I2 per PaymentIntent
    for (const f of fx) {
      const accepted = c
        .fake()
        .refunds.filter((r) => r.intentId === f.intentId)
        .reduce((a, r) => a + r.amount, 0n);
      const captured = BigInt((await c.orderRow(f.orderId)).gross_eur_cents);
      if (accepted > captured) out.push(`I2 ${f.intentId}: refunded ${accepted} > captured ${captured}`);
    }
    // I3 (global): a refund leg that is not AWAITING_APPROVAL has an APPROVED request
    const unapproved = adminSql(i3Sql());
    if (unapproved !== '0')
      out.push(`I3 ${unapproved} refund legs left AWAITING_APPROVAL without an approved request`);
    // I4 + I5: every vendor call of this run belongs to a RELEASED leg, at most once per leg
    const calls = c.fake().refundCalls.slice(refundsBefore);
    const perLeg = new Map<string, number>();
    for (const call of calls) perLeg.set(call.obligationId, (perLeg.get(call.obligationId) ?? 0) + 1);
    for (const [obligationId, n] of perLeg) {
      const row = await db()
        .selectFrom('commerce.settlement_obligation')
        .select(['released_at', 'order_id'])
        .where('id', '=', obligationId)
        .executeTakeFirst();
      if (row === undefined) continue; // another file's obligation on the shared fake
      if (row.order_id === null || !orderIds.includes(row.order_id)) continue;
      if (row.released_at === null) out.push(`I4 createRefund for the unreleased leg ${obligationId}`);
      const keys = new Set(calls.filter((x) => x.obligationId === obligationId).map((x) => x.idempotencyKey));
      if (keys.size > 1)
        out.push(`I5 leg ${obligationId} reached the vendor under ${keys.size} keys (${n} calls)`);
    }
    // I6 (ruling 7): an item in a refund state belongs to a closed application (the status trigger stamped `closed_at`)
    const open = adminSql(i6Sql(items));
    if (open !== '0')
      out.push(`I6 ${open} item(s) in a refund state under an application that is not closed`);
    return out;
  };

  it(`[t14] ${RUNS} random interleavings over 1..3 orders keep I1..I5 (seed ${SEED})`, async () => {
    console.log(`[T6-M-A3b][t14] fast-check seed=${SEED} runs=${RUNS}`);
    await fc.assert(
      fc.asyncProperty(
        fc
          .integer({ min: 1, max: 3 })
          .chain((n) => fc.tuple(fc.constant(n), fc.array(opArb(n), { minLength: 1, maxLength: 8 }))),
        async ([orders, ops]) => {
          const before = c.fake().refundCalls.length;
          const fx: Fixture[] = [];
          for (let i = 0; i < orders; i += 1) fx.push(await provision(`t14-${i}`));
          for (const op of ops) await apply(fx, op);
          // quiesce: everything approved is driven to its end, then the checker looks
          await c.makeDue();
          await c.settle();
          const v = await violations(fx, before);
          expect(v).toEqual([]);
        },
      ),
      { numRuns: RUNS, seed: SEED, endOnFailure: true },
    );
  }, 1_800_000);

  it('[t14][CONTROL] the checker sees a violation: a vendor refund for a leg that was never released trips I4 (and a released one does not)', async () => {
    const f = await provision('t14-control');
    const before = c.fake().refundCalls.length;
    const choice = await call(h, 'POST', `/api/v1/orders/${f.orderId}/items/${f.itemId}/scenario-a-choice`, {
      token: f.token,
      idem: true,
      body: { choice: 'CARD_REFUND' },
    });
    expect(choice.status, JSON.stringify(choice.body)).toBe(200);
    const leg = await db()
      .selectFrom('commerce.settlement_obligation')
      .select(['id', 'status', 'released_at'])
      .where('order_item_id', '=', f.itemId)
      .where('kind', '=', 'PARTIAL_REFUND')
      .executeTakeFirstOrThrow();
    expect([leg.status, leg.released_at]).toEqual(['AWAITING_APPROVAL', null]);
    expect(await violations([f], before)).toEqual([]); // nothing reached the vendor: clean
    // a (hypothetical) buggy driver sends the unreleased leg to the vendor
    await c.fake().createRefund({
      paymentIntentId: f.intentId,
      amountCents: 100n,
      obligationId: leg.id,
      idempotencyKey: `refund:${leg.id}:a0`,
    });
    expect((await violations([f], before)).some((x) => x.startsWith('I4'))).toBe(true);
  }, 120_000);

  it('[t14][CONTROL] I3 and I6: the checker SQL reports a violation over scratch tables (a leg released under a request nobody approved; an item in a refund state under an open application) and is clean on the corrected rows', () => {
    const scratch = (legRequestStatus: string, appStatus: string): { i3: string; i6: string } => {
      const out = adminSql(
        `CREATE TEMP TABLE so (id uuid, kind text, status text, refund_approval_request_id uuid);
         CREATE TEMP TABLE req (id uuid, status text);
         CREATE TEMP TABLE item (id uuid, item_status text);
         CREATE TEMP TABLE app (order_item_id uuid, status text);
         INSERT INTO req VALUES ('00000000-0000-4000-8000-0000000000a1', '${legRequestStatus}');
         INSERT INTO so VALUES ('00000000-0000-4000-8000-0000000000b1', 'PARTIAL_REFUND', 'PENDING', '00000000-0000-4000-8000-0000000000a1');
         INSERT INTO item VALUES ('00000000-0000-4000-8000-0000000000c1', 'REFUNDED');
         INSERT INTO app VALUES ('00000000-0000-4000-8000-0000000000c1', '${appStatus}');
         SELECT (${i3Sql('so', 'req')}) || '|' || (${i6Sql(['00000000-0000-4000-8000-0000000000c1'], 'item', 'app')})`,
      );
      // psql prints a command tag per statement: the verdict is the last line
      const [i3 = '', i6 = ''] = (out.split(String.fromCharCode(10)).pop() ?? '').split('|');
      return { i3, i6 };
    };
    expect(scratch('PENDING_APPROVAL', 'COLLECTING_DOCS')).toEqual({ i3: '1', i6: '1' }); // both violations seen
    expect(scratch('APPROVED', 'CANCELLED_INELIGIBLE')).toEqual({ i3: '0', i6: '0' }); // corrected rows are clean
  });
});
