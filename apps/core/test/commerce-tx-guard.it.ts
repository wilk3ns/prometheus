import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { assertNoL0, runTx, VendorCallUnderL0Error } from '@prometheus/db';
import type { PaymentPort } from '@prometheus/infra-ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { traceScenario } from '../../../packages/db/test/tx-trace.js';
import { guardPaymentsAgainstL0 } from '../src/modules/commerce/infra/l0-guard.js';
import { lockApplicant, lockOrder } from '../src/modules/commerce/infra/locks.js';
import { PASS, call, openHarness, type Harness, type Session } from './support/core-it.js';
import { openSeatHeadroom } from './support/campaign-seats-it.js';
import { attestations, seedCatalog, type Catalog } from './support/commerce-it.js';
import { growthViolations, structuralViolations } from './support/commerce-tx-guard.js';
import {
  defineGuardScenarios,
  guardKit,
  LARGE,
  ORDER_CREATE_GROWTH,
  PAID_COMMIT_GROWTH,
  SMALL,
  type GuardScenario,
} from './support/commerce-tx-guard-suite.js';

/**
 * [ADR-S-T8-14] The structural guard over `commerceTx` for the self-checkout, parent-pay, close / cancel-intent, late-payment and erasure
 * money paths (default config). Lock order, no vendor call under L0, a statement budget with every per-item statement NAMED (2 against 8
 * items), and the hand-reviewed baselines in `test/sql-trace/`. Regenerate them with `node scripts/sql-trace.mjs update` and review the diff
 * by hand. The refund / swap / dispute flows are in `commerce-tx-guard-vat.it.ts`, the campaign seat flows in
 * `commerce-tx-guard-campaign.it.ts`; the controls of the baseline comparator are in `commerce-tx-guard.test.ts`; the controls that need a real
 * transaction (lock order, N+1, vendor call) are at the end of this file.
 */

describe('[ADR-S-T8-14][ADR-S-T4 L0->L1->L2->L6][ADR-S-T7-23b] commerceTx structural guard (default config)', () => {
  let h: Harness;
  let cat: Catalog;
  let restoreSeatCap: () => void = () => undefined;
  beforeAll(async () => {
    // the baselines carry the campaign statements: seats taken by earlier files must not turn the campaign off (room for the 2 + 8 item runs of every scenario)
    restoreSeatCap = openSeatHeadroom(200);
    h = await openHarness();
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    restoreSeatCap();
    await h?.close();
  });
  const { c, items, buyer } = guardKit(
    () => h,
    () => cat,
  );

  const parentLink = async (s: Session, n: number) => {
    const q = await c.quoteOk(s, items(n));
    const r = await call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: q['quote_id'], turnstile_token: PASS },
    });
    return { r, q, token: String(r.body['share_url']).split('#')[1] ?? '' };
  };

  const scenarios: GuardScenario[] = [
    {
      name: 'order-create',
      sized: true,
      budget: { maxStatementsPerTx: 50, maxTxs: 2, growth: ORDER_CREATE_GROWTH },
      run: async (n) => {
        const s = await buyer('order-create');
        const q = await c.quoteOk(s, items(n));
        const { value, txs, dropped } = await traceScenario(() => c.order(s, q['quote_id']));
        expect(value.status, JSON.stringify(value.body)).toBe(201);
        return { txs, dropped };
      },
    },
    {
      name: 'paid-commit',
      sized: true,
      budget: { maxStatementsPerTx: 65, maxTxs: 1, growth: PAID_COMMIT_GROWTH },
      run: async (n) => {
        const s = await buyer('paid-commit');
        const placed = await c.placeOrder(s, items(n));
        const { txs, dropped } = await traceScenario(() => c.pay(placed.intentId));
        expect(await c.orderRow(placed.orderId)).toMatchObject({ status: 'PAID' });
        return { txs, dropped };
      },
    },
    {
      name: 'parent-link-create',
      sized: true,
      budget: { maxStatementsPerTx: 50, maxTxs: 1, growth: ORDER_CREATE_GROWTH },
      run: async (n) => {
        const s = await buyer('parent-link');
        const q = await c.quoteOk(s, items(n));
        const { value, txs, dropped } = await traceScenario(() =>
          call(h, 'POST', '/api/v1/orders/parent-link', {
            token: s.accessToken,
            idem: true,
            body: { quote_id: q['quote_id'], turnstile_token: PASS },
          }),
        );
        expect(value.status, JSON.stringify(value.body)).toBe(201);
        return { txs, dropped };
      },
    },
    {
      name: 'parent-checkout',
      sized: true,
      budget: { maxStatementsPerTx: 20, maxTxs: 2, growth: [] },
      run: async (n) => {
        const s = await buyer('parent-checkout');
        const link = await parentLink(s, n);
        expect(link.r.status, JSON.stringify(link.r.body)).toBe(201);
        const { value, txs, dropped } = await traceScenario(() =>
          call(h, 'POST', '/api/v1/pay/checkout', {
            body: {
              token: link.token,
              locale: 'en',
              priced_sha256: link.q['priced_sha256'],
              attestations: attestations('en'),
              idempotency_key: randomUUID(),
            },
            headers: { 'x-test-ip-country': 'AZ' },
          }),
        );
        expect(value.status, JSON.stringify(value.body)).toBe(200);
        return { txs, dropped };
      },
    },
    {
      name: 'unpaid-close',
      sized: true,
      budget: { maxStatementsPerTx: 15, maxTxs: 2, growth: [] },
      run: async (n) => {
        const s = await buyer('unpaid-close');
        const { orderId } = await c.placeOrder(s, items(n));
        const { txs, dropped } = await traceScenario(async () => {
          const closeId = await h.runtime.commerce.orders.requestClose(orderId, 'OPS');
          if (closeId !== undefined) await h.runtime.commerce.driver.kick(closeId);
          await c.settle();
        });
        expect((await c.orderRow(orderId)).status).toBe('CANCELLED');
        return { txs, dropped };
      },
    },
    {
      name: 'cancel-intent',
      sized: false,
      budget: { maxStatementsPerTx: 5, maxTxs: 3, growth: [] },
      run: async () => {
        const s = await buyer('cancel-intent');
        const { orderId } = await c.placeOrder(s, items(2));
        const closeId = await h.runtime.commerce.orders.requestClose(orderId, 'OPS');
        if (closeId !== undefined) await h.runtime.commerce.driver.kick(closeId);
        await c.settle();
        const found = await h.runtime.commerce.orders.findOrder(orderId);
        if (found === undefined) throw new Error('order vanished');
        // a closed order whose view claims no attached intent: minting for it can never attach (the orphan path of CANCEL_INTENT)
        const view = { ...found, providerPaymentIntentId: null };
        const { txs, dropped } = await traceScenario(async () => {
          await expect(h.runtime.commerce.intents.mint(view)).rejects.toMatchObject({
            code: 'STATE_CONFLICT',
          });
          const [ob] = await h.runtime.db
            .selectFrom('commerce.settlement_obligation')
            .select('id')
            .where('order_id', '=', orderId)
            .where('kind', '=', 'CANCEL_INTENT')
            .execute();
          await c.makeDue(ob?.id);
          await c.settle();
        });
        return { txs, dropped };
      },
    },
    {
      name: 'late-payment-refund',
      sized: true,
      budget: { maxStatementsPerTx: 35, maxTxs: 2, growth: [] },
      run: async (n) => {
        const s = await buyer('late-refund');
        await c.earn(s.applicantId, 'SWAP_CREDIT', 1_500);
        const { orderId, intentId } = await c.placeOrder(s, items(n));
        await sql`SELECT commerce.credit_release_for_order(${orderId}::uuid)`.execute(h.runtime.db);
        await h.runtime.db
          .updateTable('commerce.order')
          .set({ status: 'CANCELLED', close_reason: 'OPS' })
          .where('id', '=', orderId)
          .execute();
        // the released credit is gone before the late payment lands: the order cannot be honoured, it is refunded in full
        const [head] = await c.heads(s.applicantId);
        await sql`SELECT commerce.credit_transition(${head?.id ?? ''}::uuid, ${randomUUID()}::uuid, 'EXPIRED', 'EXPIRY')`.execute(
          h.runtime.db,
        );
        const { txs, dropped } = await traceScenario(async () => {
          await c.pay(intentId);
          await c.approveRefunds();
        });
        expect((await c.orderRow(orderId)).status).toBe('FAILED');
        return { txs, dropped };
      },
    },
    {
      name: 'account-erasure-paid',
      sized: true,
      budget: { maxStatementsPerTx: 20, maxTxs: 1, growth: [] },
      run: async (n) => {
        const s = await buyer('erase-paid');
        const placed = await c.placeOrder(s, items(n));
        expect(await c.payStatus(placed.intentId)).toBe('PAID');
        const { value, txs, dropped } = await traceScenario(() =>
          call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } }),
        );
        expect(value.status, JSON.stringify(value.body)).toBe(204);
        return { txs, dropped };
      },
    },
    {
      name: 'account-erasure-open-order',
      sized: true,
      budget: { maxStatementsPerTx: 15, maxTxs: 3, growth: [] },
      run: async (n) => {
        const s = await buyer('erase-open');
        await c.placeOrder(s, items(n));
        const { value, txs, dropped } = await traceScenario(() =>
          call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } }),
        );
        expect(value.status, JSON.stringify(value.body)).toBe(204);
        return { txs, dropped };
      },
    },
  ];
  defineGuardScenarios(scenarios);

  it('CONTROL (a) locks taken in the wrong order (L2 before L1) fail with the order named', async () => {
    const { txs } = await traceScenario(() =>
      runTx(h.runtime.db, 'COMMERCE', async (trx) => {
        await lockOrder(trx, randomUUID());
        await lockApplicant(trx, randomUUID());
      }),
    );
    const found = structuralViolations(txs);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/lock order violated: L1 at statement #2 after L2 at statement #1/);
    const ok = await traceScenario(() =>
      runTx(h.runtime.db, 'COMMERCE', async (trx) => {
        await lockApplicant(trx, randomUUID());
        await lockOrder(trx, randomUUID());
      }),
    );
    expect(structuralViolations(ok.txs)).toEqual([]);
  });

  it('CONTROL (b) an N+1 loop, and swapping one growing statement for another, fail with the statement named', async () => {
    const loop = async (n: number, table = 'order') =>
      (
        await traceScenario(() =>
          runTx(h.runtime.db, 'COMMERCE', async (trx) => {
            for (let i = 0; i < n; i += 1)
              await sql`SELECT 1 FROM ${sql.table(`commerce.${table}`)} WHERE id = ${randomUUID()}::uuid`.execute(
                trx,
              );
          }),
        )
      ).txs;
    const none = { maxStatementsPerTx: 100, maxTxs: 1, growth: [] };
    const found = growthViolations(
      { items: SMALL, txs: await loop(SMALL) },
      { items: LARGE, txs: await loop(LARGE) },
      none,
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(
      /^N\+1: \+6 x select 1 from commerce\."?order"? where id = \$n::uuid\n {4}the statement count grows with the items/,
    );
    // the declared growth is "select ... from commerce.order"; the loop moves to another table: the swap is refused
    const declared = {
      ...none,
      growth: [{ match: 'select 1 from commerce.order where id', perItem: 1, why: 'control' }],
    };
    expect(
      growthViolations(
        { items: SMALL, txs: await loop(SMALL) },
        { items: LARGE, txs: await loop(LARGE) },
        declared,
      ),
    ).toEqual([]);
    const swapped = growthViolations(
      { items: SMALL, txs: await loop(SMALL, 'order_item') },
      { items: LARGE, txs: await loop(LARGE, 'order_item') },
      declared,
    );
    expect(swapped).toHaveLength(1);
    expect(swapped[0]).toMatch(/N\+1: \+6 x select 1 from commerce\.order_item/);
  });

  it('CONTROL (d) a query on a second connection inside a COMMERCE unit of work is flagged', async () => {
    const { txs } = await traceScenario(() =>
      runTx(h.runtime.db, 'COMMERCE', async () => {
        // `db` instead of the transaction handle: another connection, outside the transaction's locks and rollback
        await sql`SELECT 1`.execute(h.runtime.db);
      }),
    );
    expect(structuralViolations(txs)).toEqual([
      'tx #0 (COMMERCE): statements went out on 2 connections: a query inside the unit of work bypassed the transaction handle',
    ]);
  });

  it('CONTROL (e) a transaction left running by the scenario is awaited (and a bound turns a stuck one into a failure)', async () => {
    const tail = () =>
      runTx(h.runtime.db, 'COMMERCE', async (trx) => {
        await sql`SELECT pg_sleep(0.4)`.execute(trx);
      });
    const waited = await traceScenario(() => {
      void tail(); // fire and forget: the scenario returns while the transaction is still open
      return Promise.resolve();
    });
    expect(waited.txs).toHaveLength(1);
    expect(waited.txs[0]?.statements.map((st) => st.sql)).toContain('SELECT pg_sleep(0.4)');
    await expect(
      traceScenario(
        () => {
          void tail();
          return Promise.resolve();
        },
        { openAttemptWaitMs: 50 },
      ),
    ).rejects.toThrow(/still open 50 ms after the scenario returned/);
  });

  it('CONTROL (c) a vendor port called while L0 is held fails, even when the caller swallows the error', async () => {
    const vendor = {
      createPaymentIntent: () => Promise.reject(new Error('the vendor must not be reached')),
    } as unknown as PaymentPort;
    const guarded = guardPaymentsAgainstL0(vendor);
    let thrown: unknown;
    const { txs } = await traceScenario(() =>
      runTx(h.runtime.db, 'COMMERCE', async () => {
        try {
          await guarded.createPaymentIntent({} as never);
        } catch (error) {
          thrown = error;
        }
      }),
    );
    expect(thrown).toBeInstanceOf(VendorCallUnderL0Error);
    expect(structuralViolations(txs)).toEqual([
      'tx #0 (COMMERCE): vendor call while L0 is held: payments.createPaymentIntent',
    ]);
    expect(() => assertNoL0('outside')).not.toThrow();
  });
});
