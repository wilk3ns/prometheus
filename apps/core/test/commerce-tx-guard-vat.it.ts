import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import type { CartItem } from '@prometheus/contracts';
import { traceScenario } from '../../../packages/db/test/tx-trace.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { seedCatalog, type Catalog } from './support/commerce-it.js';
import { defineGuardScenarios, guardKit, type GuardScenario } from './support/commerce-tx-guard-suite.js';

/**
 * [ADR-S-T8-14] The structural guard over the VAT-inclusive (Option C, post-STS) money paths: Scenario A (swap credit and card refund),
 * swaps (equal tier, SWAP_DELTA) and the dispute clawback (opened, won, lost). Same four checks as `commerce-tx-guard.it.ts`. These flows
 * act on one item of an order, so they run at a fixed cart of 2; the cart-size growth of the paid commit they share is measured in
 * `paid-commit`.
 */
describe('[ADR-S-T8-14][ADR-S-T5 Scenario A][R-14] commerceTx structural guard (VAT-inclusive config)', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      CAMPAIGNS_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const { c, items, buyer } = guardKit(
    () => h,
    () => cat,
  );

  const appOf = (applicantId: string, programId: string) =>
    h.runtime.db
      .selectFrom('apps.application')
      .selectAll()
      .where('applicant_id', '=', applicantId)
      .where('program_id', '=', programId)
      .where('status', '!=', 'SWAPPED_CLOSED')
      .executeTakeFirstOrThrow();
  const paid = async (tag: string) => {
    const s = await buyer(tag);
    const placed = await c.placeOrder(s, items(2));
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    return { s, ...placed };
  };
  const swapCall = (s: Session, appId: string, target: CartItem) =>
    call(h, 'POST', `/api/v1/applications/${appId}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: target.program_id, admission_season: target.admission_season },
    });
  const choose = (s: Session, orderId: string, itemId: string, choice: 'SWAP_CREDIT' | 'CARD_REFUND') =>
    call(h, 'POST', `/api/v1/orders/${orderId}/items/${itemId}/scenario-a-choice`, {
      token: s.accessToken,
      idem: true,
      body: { choice },
    });

  /** A paid [T2, T3] order whose T3 application is swapped down to T1: EUR 46.00 SWAP_CREDIT, the lineage a dispute claws back from. */
  const withSwapCredit = async (tag: string) => {
    const p = await paid(tag);
    const app = await appOf(p.s.applicantId, cat.t3.program_id);
    await c.eligible(p.s.applicantId, [cat.t1]);
    const r = await swapCall(p.s, app.id, cat.t1);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return p;
  };
  const dispute = async (
    intentId: string,
    o: Parameters<ReturnType<typeof c.fake>['signedDispute']>[1] = {},
  ) => {
    const r = await c.webhook(c.fake().signedDispute(intentId, o));
    expect(r.status).toBe(200);
    await c.settle();
  };

  const within = (maxStatementsPerTx: number, maxTxs: number) => ({ maxStatementsPerTx, maxTxs, growth: [] });
  const scenarios: GuardScenario[] = [
    {
      name: 'scenario-a-swap-credit',
      sized: false,
      budget: within(25, 2),
      run: async () => {
        const { s, orderId } = await paid('sa-credit');
        const app = await appOf(s.applicantId, cat.t3.program_id);
        const { value, txs, dropped } = await traceScenario(async () => {
          await c.enterIneligible(app.id);
          const item = await h.runtime.db
            .selectFrom('commerce.order_item')
            .select('id')
            .where('id', '=', app.order_item_id)
            .executeTakeFirstOrThrow();
          return choose(s, orderId, item.id, 'SWAP_CREDIT');
        });
        expect(value.status, JSON.stringify(value.body)).toBe(200);
        return { txs, dropped };
      },
    },
    {
      name: 'scenario-a-card-refund',
      sized: false,
      budget: within(25, 3),
      run: async () => {
        const { s, orderId } = await paid('sa-card');
        const app = await appOf(s.applicantId, cat.t3.program_id);
        const { value, txs, dropped } = await traceScenario(async () => {
          await c.enterIneligible(app.id);
          const r = await choose(s, orderId, app.order_item_id, 'CARD_REFUND');
          await c.settle();
          await c.approveRefunds();
          return r;
        });
        expect(value.status, JSON.stringify(value.body)).toBe(200);
        expect((await c.orderRow(orderId)).status).toBe('PARTIALLY_REFUNDED');
        return { txs, dropped };
      },
    },
    {
      name: 'swap-equal-tier',
      sized: false,
      budget: within(30, 1),
      run: async () => {
        const { s } = await paid('swap-equal');
        const app = await appOf(s.applicantId, cat.t3.program_id);
        await c.eligible(s.applicantId, [cat.t3b]);
        const { value, txs, dropped } = await traceScenario(() => swapCall(s, app.id, cat.t3b));
        expect(value.status, JSON.stringify(value.body)).toBe(200);
        return { txs, dropped };
      },
    },
    {
      name: 'swap-delta',
      sized: false,
      budget: within(50, 4),
      run: async () => {
        const { s } = await paid('swap-delta');
        const app = await appOf(s.applicantId, cat.t2.program_id);
        await c.eligible(s.applicantId, [cat.t3b]);
        const { txs, dropped } = await traceScenario(async () => {
          const r = await swapCall(s, app.id, cat.t3b);
          expect(r.body['result'], JSON.stringify(r.body)).toBe('PAYMENT_REQUIRED');
          const q = await call(h, 'POST', '/api/v1/cart/quote', {
            token: s.accessToken,
            idem: true,
            body: r.body['swap_quote_inputs'],
          });
          expect(q.status, JSON.stringify(q.body)).toBe(201);
          const o = await c.order(s, q.body['quote_id']);
          expect(o.status, JSON.stringify(o.body)).toBe(201);
          const row = await c.orderRow(String(o.body['order_id']));
          expect(await c.payStatus(row.provider_payment_intent_id ?? '')).toBe('PAID');
        });
        return { txs, dropped };
      },
    },
    {
      name: 'dispute-opened',
      sized: false,
      budget: within(25, 1),
      run: async () => {
        const { orderId, intentId } = await withSwapCredit('disp-open');
        const { txs, dropped } = await traceScenario(() => dispute(intentId, { amountCents: 3000n }));
        expect((await c.orderRow(orderId)).status).toBe('DISPUTED');
        return { txs, dropped };
      },
    },
    {
      name: 'dispute-won',
      sized: false,
      budget: within(20, 1),
      run: async () => {
        const { orderId, intentId } = await withSwapCredit('disp-won');
        const signed = c.fake().signedDispute(intentId, { amountCents: 3000n });
        expect((await c.webhook(signed)).status).toBe(200);
        await c.settle();
        const { txs, dropped } = await traceScenario(() =>
          dispute(intentId, {
            type: 'charge.dispute.closed',
            status: 'won',
            disputeId: signed.disputeId,
            amountCents: 3000n,
          }),
        );
        expect((await c.orderRow(orderId)).status).toBe('PAID');
        return { txs, dropped };
      },
    },
    {
      name: 'dispute-lost',
      sized: false,
      budget: within(20, 1),
      run: async () => {
        const { orderId, intentId } = await withSwapCredit('disp-lost');
        const signed = c.fake().signedDispute(intentId, { amountCents: 3000n });
        expect((await c.webhook(signed)).status).toBe(200);
        await c.settle();
        const { txs, dropped } = await traceScenario(() =>
          dispute(intentId, {
            type: 'charge.dispute.closed',
            status: 'lost',
            disputeId: signed.disputeId,
            amountCents: 3000n,
          }),
        );
        expect((await c.orderRow(orderId)).status).toBe('DISPUTED');
        return { txs, dropped };
      },
    },
  ];
  defineGuardScenarios(scenarios);
});
