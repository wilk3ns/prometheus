import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { connectAs, pgErrorCode, withSerializable, type Database } from '@prometheus/db';
import { itConnection } from '@prometheus/db/testing';
import { completedAccount, openHarness, type Harness } from './support/core-it.js';

/**
 * [T4-G4] Credit ledger conservation & concurrency (ENG-T4 §2.3, §6 Gate 4):
 *  - app_core can never INSERT / UPDATE / DELETE / TRUNCATE `commerce.credit_ledger` directly (42501);
 *  - random interleavings of earn / partial + full reserve / release / consume / transition / expiry, run by THREE
 *    parallel sessions through the SECURITY DEFINER API, keep Σ leaf.amount === root.amount for every root
 *    (0 double spends, 0 negative remainders) and the 150 EUR / season PROMO_CREDIT originating-root cap (23514).
 */
describe('[T4-G4] credit ledger: append-only, leaf conservation, concurrency, season cap', () => {
  let h: Harness;
  const sessions: Database[] = [];
  beforeAll(async () => {
    h = await openHarness();
    for (let i = 0; i < 3; i += 1)
      sessions.push(await connectAs('app_core', { ...itConnection('app_core'), maxConnections: 4 }));
  });
  afterAll(async () => {
    for (const s of sessions) await s.destroy();
    await h?.close();
  });

  const code = async (work: () => Promise<unknown>) => {
    try {
      await work();
      return 'OK';
    } catch (error) {
      return pgErrorCode(error) ?? (error instanceof Error ? error.name : 'unknown');
    }
  };

  /**
   * A minimal order row the reservations can point at (app_core may write orders; only the ledger is walled). `null`: an order with
   * no applicant (an applicant has at most one OPEN cart order, and the ledger functions never read the order's owner).
   */
  const newOrder = async (applicantId: string | null): Promise<string> => {
    const id = randomUUID();
    await h.runtime.db
      .insertInto('commerce.order')
      .values({
        id,
        order_ref: `PRM-IT-${id.slice(0, 12)}`,
        applicant_id: applicantId,
        season_code: '2027-FALL',
        catalog_used: 'OPTION_C_VAT_INCLUSIVE',
        price_set_id: sql<string>`(SELECT id FROM commerce.active_price_set('OPTION_C_VAT_INCLUSIVE'))`,
        priced_inputs_json: '{}',
        priced_sha256: '0'.repeat(64),
        status: 'PENDING_PAYMENT',
        tax_jurisdiction: 'AZ',
        az_vat_regime: 'POST_STS_INCLUSIVE',
        list_subtotal_eur_cents: '0',
        gross_eur_cents: '0',
        net_eur_cents: '0',
        payment_window_expires_at: new Date(Date.now() + 3_600_000),
      })
      .execute();
    return id;
  };

  const earn = (db: Database, applicantId: string, type: string, cents: number, status = 'AVAILABLE') =>
    withSerializable(db, (trx) =>
      sql`SELECT commerce.credit_earn(${randomUUID()}::uuid, ${applicantId}::uuid, ${type}, ${status}, ${cents}::bigint,
        '2027-FALL'::varchar, ${type === 'SWAP_CREDIT' ? 'PRE_PREFILL_SWAP_CREDIT' : 'REFERRAL_EARNED'})`.execute(
        trx,
      ),
    );

  /** The originating PROMO_CREDIT roots of an applicant, summed: what the season cap bounds. */
  const promoTotal = async (applicantId: string): Promise<number> => {
    const { rows } = await sql<{ n: string }>`
      SELECT coalesce(sum(amount_eur_cents), 0) AS n FROM commerce.credit_ledger
       WHERE applicant_id = ${applicantId}::uuid AND credit_type = 'PROMO_CREDIT' AND root_id = id`.execute(
      h.runtime.db,
    );
    return Number(rows[0]?.n);
  };

  it('app_core: direct INSERT / UPDATE / DELETE / TRUNCATE on commerce.credit_ledger fail 42501', async () => {
    const s = await completedAccount(h, 'ledger-wall');
    await earn(h.runtime.db, s.applicantId, 'SWAP_CREDIT', 500);
    const db = h.runtime.db;
    const id = randomUUID();
    expect(
      await code(() =>
        sql`INSERT INTO commerce.credit_ledger (id, applicant_id, credit_type, status, amount_eur_cents, root_id, season_code, reason_code, expires_at)
            VALUES (${id}::uuid, ${s.applicantId}::uuid, 'SWAP_CREDIT', 'AVAILABLE', 100, ${id}::uuid, '2027-FALL', 'OPS_CORRECTION', now())`.execute(
          db,
        ),
      ),
    ).toBe('42501');
    expect(
      await code(() =>
        sql`UPDATE commerce.credit_ledger SET amount_eur_cents = 99999 WHERE applicant_id = ${s.applicantId}::uuid`.execute(
          db,
        ),
      ),
    ).toBe('42501');
    expect(
      await code(() =>
        sql`DELETE FROM commerce.credit_ledger WHERE applicant_id = ${s.applicantId}::uuid`.execute(db),
      ),
    ).toBe('42501');
    expect(await code(() => sql`TRUNCATE commerce.credit_ledger`.execute(db))).toBe('42501');
  });

  it('the 150 EUR / season PROMO_CREDIT cap counts originating roots only and refuses the overflow (23514)', async () => {
    const s = await completedAccount(h, 'ledger-cap');
    for (let i = 0; i < 6; i += 1)
      await earn(h.runtime.db, s.applicantId, 'PROMO_CREDIT', 2500, 'PENDING_VEST');
    expect(await code(() => earn(h.runtime.db, s.applicantId, 'PROMO_CREDIT', 1, 'PENDING_VEST'))).toBe(
      '23514',
    );
    // concurrent earns from three sessions can never jointly cross the cap. How many of them commit at once is not the guarantee: a loser of the race may run out of its immediate retries
    const t = await completedAccount(h, 'ledger-cap-race');
    const earnPromo = (i: number): Promise<string> =>
      code(() => earn(sessions[i % 3] as Database, t.applicantId, 'PROMO_CREDIT', 2500, 'PENDING_VEST'));
    const outcomes = await Promise.all(Array.from({ length: 9 }, (_, i) => earnPromo(i)));
    const committed = outcomes.filter((o) => o === 'OK').length;
    expect(committed).toBeLessThanOrEqual(6);
    // the cap refuses only what would cross it: a 23514 while a seat under the cap was still free would be a false refusal
    if (outcomes.includes('23514')) expect(committed).toBe(6);
    expect(
      outcomes
        .filter((o) => o !== 'OK')
        .every((o) => o === '23514' || o === 'SerializableRetriesExhaustedError'),
    ).toBe(true);
    expect(await promoTotal(t.applicantId)).toBe(committed * 2500);
    // the losers that never got a verdict, retried one after the other: the cap fills to exactly six, and every other earn is refused by the cap itself
    const settled: string[] = [];
    for (const [i, o] of outcomes.entries())
      settled.push(o === 'SerializableRetriesExhaustedError' ? await earnPromo(i) : o);
    expect(settled.filter((o) => o === 'OK')).toHaveLength(6);
    expect(settled.filter((o) => o === '23514')).toHaveLength(3);
    expect(await promoTotal(t.applicantId)).toBe(15_000);
  });

  type Op =
    | { kind: 'earn'; amount: number }
    | { kind: 'reserve'; pick: number; frac: number; order: number }
    | { kind: 'release'; order: number }
    | { kind: 'consume'; order: number }
    | { kind: 'expire'; pick: number };

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ kind: fc.constant('earn' as const), amount: fc.integer({ min: 1, max: 5000 }) }),
    fc.record({
      kind: fc.constant('reserve' as const),
      pick: fc.nat(),
      frac: fc.double({ min: 0.05, max: 1, noNaN: true }),
      order: fc.integer({ min: 0, max: 2 }),
    }),
    fc.record({ kind: fc.constant('release' as const), order: fc.integer({ min: 0, max: 2 }) }),
    fc.record({ kind: fc.constant('consume' as const), order: fc.integer({ min: 0, max: 2 }) }),
    fc.record({ kind: fc.constant('expire' as const), pick: fc.nat() }),
  );

  const run = async (db: Database, applicantId: string, orders: readonly string[], op: Op): Promise<string> =>
    code(() =>
      withSerializable(
        db,
        async (trx) => {
          const order = orders['order' in op ? op.order : 0] ?? '';
          switch (op.kind) {
            case 'earn':
              await sql`SELECT commerce.credit_earn(${randomUUID()}::uuid, ${applicantId}::uuid, 'SWAP_CREDIT', 'AVAILABLE',
                ${op.amount}::bigint, '2027-FALL'::varchar, 'PRE_PREFILL_SWAP_CREDIT')`.execute(trx);
              return;
            case 'release':
              await sql`SELECT commerce.credit_release_for_order(${order}::uuid)`.execute(trx);
              return;
            case 'consume':
              await sql`SELECT commerce.credit_consume_for_order(${order}::uuid)`.execute(trx);
              return;
            case 'reserve':
            case 'expire': {
              const heads = await trx
                .selectFrom('commerce.credit_head')
                .select(['id', 'amount_eur_cents'])
                .where('applicant_id', '=', applicantId)
                .where('status', '=', 'AVAILABLE')
                .orderBy('id')
                .execute();
              const head = heads[op.pick % Math.max(1, heads.length)];
              if (head?.id === null || head === undefined) return;
              if (op.kind === 'expire') {
                await sql`SELECT commerce.credit_transition(${head.id}::uuid, ${randomUUID()}::uuid, 'EXPIRED', 'EXPIRY')`.execute(
                  trx,
                );
                return;
              }
              const amount = Math.max(1, Math.floor(Number(head.amount_eur_cents) * op.frac));
              await sql`SELECT commerce.credit_reserve(${head.id}::uuid, ${randomUUID()}::uuid, ${randomUUID()}::uuid,
                ${amount}::bigint, ${order}::uuid)`.execute(trx);
              return;
            }
          }
        },
        { maxAttempts: 8 },
      ),
    );

  it('3 parallel sessions x random interleavings keep Σ leaves === root for every root (0 drift)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.tuple(
          fc.array(opArb, { minLength: 5, maxLength: 14 }),
          fc.array(opArb, { minLength: 5, maxLength: 14 }),
          fc.array(opArb, { minLength: 5, maxLength: 14 }),
        ),
        async (lanes) => {
          const s = await completedAccount(h, 'ledger-prop');
          await earn(h.runtime.db, s.applicantId, 'SWAP_CREDIT', 4000);
          await earn(h.runtime.db, s.applicantId, 'SWAP_CREDIT', 2500);
          const orders = [await newOrder(null), await newOrder(null), await newOrder(null)];
          const outcomes = await Promise.all(
            lanes.map(async (ops, lane) => {
              const out: string[] = [];
              for (const op of ops)
                out.push(await run(sessions[lane] as Database, s.applicantId, orders, op));
              return out;
            }),
          );
          // only the expected refusals: double reservation of one head (23505), a no-longer-AVAILABLE head (23514),
          // serialization give-ups after retries
          for (const o of outcomes.flat())
            expect(['OK', '23505', '23514', 'SerializableRetriesExhaustedError']).toContain(o);
          const { rows } = await sql<{
            root_id: string;
            root_amt: string;
            leaf_sum: string;
            negatives: string;
          }>`
          SELECT r.id AS root_id, r.amount_eur_cents AS root_amt,
                 (SELECT coalesce(sum(l.amount_eur_cents), 0) FROM commerce.credit_head l WHERE l.root_id = r.id) AS leaf_sum,
                 (SELECT count(*) FROM commerce.credit_ledger x WHERE x.root_id = r.id AND x.amount_eur_cents <= 0) AS negatives
            FROM commerce.credit_ledger r
           WHERE r.applicant_id = ${s.applicantId}::uuid AND r.root_id = r.id`.execute(h.runtime.db);
          expect(rows.length).toBeGreaterThanOrEqual(2);
          for (const r of rows) {
            expect(r.leaf_sum, `root ${r.root_id}`).toBe(r.root_amt);
            expect(Number(r.negatives)).toBe(0);
          }
          // no head was ever spent twice: each row has at most one superseder and one split child
          const dup = await sql<{ n: string }>`
          SELECT count(*) AS n FROM (
            SELECT supersedes_id FROM commerce.credit_ledger WHERE applicant_id = ${s.applicantId}::uuid AND supersedes_id IS NOT NULL
             GROUP BY supersedes_id HAVING count(*) > 1) d`.execute(h.runtime.db);
          expect(Number(dup.rows[0]?.n)).toBe(0);
        },
      ),
      { numRuns: 12 },
    );
  });
});
