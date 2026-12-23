import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { pgErrorCode, toKysely } from '@prometheus/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { backoffMs } from '../src/modules/commerce/domain/obligations.js';
import { evaluateRetryNow } from '../src/modules/commerce/domain/resolution.js';
import { ObligationWriter } from '../src/modules/commerce/infra/obligation-store.js';
import { PaidCommitter } from '../src/modules/commerce/infra/paid-commit.js';
import { auditCountOf, auditText, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { openHarness, type Harness } from './support/core-it.js';
import { inStepUpTx } from './support/step-up-it.js';

const TICKET = 'OPS-4711';

/** [ARCHITECT-P12-BE2-EXIT section 2, B][migration 0040] `POST /admin/settlement-obligations/:obligationId/retry-now`: the audited "the cause is fixed, try again now", over the real routes and roles. */
describe('[T8-P13] retry-now of an obligation in backoff', () => {
  let h: Harness;
  let ops: RouteHarness;
  let cat: Catalog;
  const c = commerceIt(() => h);
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' });
    ops = await openRouteHarness();
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await ops?.close();
    await h?.close();
  });

  const payload = (obligationId: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    obligation_id: obligationId,
    action: 'RETRY_NOW',
    resolution: null,
    external_ref: null,
    note_code: 'RETRY_AFTER_CAUSE_FIXED',
    ticket_ref: TICKET,
    payee_verified_same_as_payer: false,
    ...over,
  });
  const path = (id: string, route = 'retry-now') => `/api/v1/admin/settlement-obligations/${id}/${route}`;
  const retryNow = (id: string, over: Record<string, unknown> = {}) =>
    ops.signed('OPS_MANAGER', 'POST', path(id), 'SETTLEMENT_RESOLVE', payload(id, over));

  const state = (id: string) =>
    adminSql(
      `SELECT status || '/' || consecutive_failures || '/' || attempts FROM commerce.settlement_obligation WHERE id = '${id}'`,
    );
  /** Seconds until the obligation's next attempt, on the database clock. */
  const dueInSeconds = (id: string): number =>
    Number(
      adminSql(
        `SELECT round(extract(epoch FROM run_at - now())) FROM apps.due_timer WHERE dedupe_key = 'drive:${id}' AND fired_at IS NULL`,
      ),
    );
  const auditRows = (id: string): number =>
    Number(
      adminSql(
        `SELECT count(*) FROM commerce.settlement_resolution_audit WHERE obligation_id = '${id}' AND action = 'RETRY_NOW'`,
      ),
    );
  const broken = () => vi.spyOn(PaidCommitter.prototype, 'paidIn').mockRejectedValue(new Error('IT_FAULT'));

  /** A 100 % credit order whose paid commit threw three times: open, its `ORDER_PAID` in backoff, and the expiry's close waiting behind it. */
  const stuckOrder = async (tag: string) => {
    const s = await c.buyer(`p13r-${tag}-${randomUUID().slice(0, 6)}`);
    await c.earn(s.applicantId, 'SWAP_CREDIT', 100_000);
    const fault = broken();
    const o = await c.placeOrder(s, [cat.t2, cat.t3]);
    const id = (await c.obligations(o.orderId)).find((x) => x.kind === 'ORDER_PAID')?.id ?? '';
    for (let i = 0; i < 2; i += 1) {
      await c.makeDue(id);
      await c.settle();
    }
    expect(state(id)).toBe('PENDING/3/3');
    expect(dueInSeconds(id)).toBeGreaterThan(5);
    return { s, orderId: o.orderId, id, fault };
  };
  const status = async (orderId: string) => (await c.orderRow(orderId)).status;

  it('the fault is fixed: one audit row, the timer is due now, the failure count and the order untouched; the drain then pays the order, the waiting close finds nothing to close, and the student can buy again', async () => {
    const { s, orderId, id, fault } = await stuckOrder('fixed');
    adminSql(`UPDATE commerce."order" SET created_at = now() - interval '1 minute' WHERE id = '${orderId}'`);
    await c.timeTravel(2); // the payment window expires: the close waits for the paid commit
    fault.mockRestore();

    const r = await retryNow(id);
    expect([r.status, r.body]).toEqual([200, { obligation_id: id, action: 'RETRY_NOW' }]);
    expect(auditRows(id)).toBe(1);
    expect(
      adminSql(
        `SELECT operator_id || '/' || note_code || '/' || ticket_ref FROM commerce.settlement_resolution_audit WHERE obligation_id = '${id}'`,
      ),
    ).toBe(`${ops.admin('OPS_MANAGER').id}/RETRY_AFTER_CAUSE_FIXED/${TICKET}`);
    expect(auditCountOf('SETTLEMENT_RETRY_NOW', id)).toBe(1);
    expect(auditText('SETTLEMENT_RETRY_NOW', id)).toContain('settlement RETRY_NOW: RETRY_AFTER_CAUSE_FIXED');
    expect(dueInSeconds(id)).toBeLessThanOrEqual(0);
    expect(state(id)).toBe('PENDING/3/3');
    expect(await status(orderId)).toBe('PENDING_PAYMENT');

    await c.settle();
    expect(await status(orderId)).toBe('PAID');
    await c.makeDue();
    await c.settle();
    expect(
      (await c.obligations(orderId))
        .filter((x) => x.kind === 'CLOSE_ORDER')
        .map((x) => [x.status, x.reason_code]),
    ).toEqual([['SUCCEEDED', 'NOT_OPEN']]);
    const next = await c.placeOrder(s, [cat.t1]);
    expect(await status(next.orderId)).not.toBe('CANCELLED');
  });

  it('FAILING CONTROL: without the nudge the audited retry changes nothing: the drain finds nothing due and the order stays open', async () => {
    const { orderId, id, fault } = await stuckOrder('no-nudge');
    fault.mockRestore();
    const nudge = vi.spyOn(ObligationWriter.prototype, 'nudgeIn').mockResolvedValue();
    try {
      expect((await retryNow(id)).status).toBe(200);
    } finally {
      nudge.mockRestore();
    }
    await c.settle();
    expect(await status(orderId)).toBe('PENDING_PAYMENT');
  });

  describe('the fault is still there', () => {
    /** Retries under the fault and answers the state and the wait the failed attempt left behind. */
    const retryUnderFault = async (tag: string) => {
      const { id, fault } = await stuckOrder(tag);
      try {
        expect((await retryNow(id)).status).toBe(200);
        await c.settle();
      } finally {
        fault.mockRestore();
      }
      return { state: state(id), dueIn: dueInSeconds(id) };
    };
    const FOURTH_BACKOFF_S = backoffMs('ORDER_PAID', 4) / 1000;

    it('the attempt fails once more: failures go up by one and the backoff goes on from where it was, never from 5 s again', async () => {
      const after = await retryUnderFault('still');
      expect(after.state).toBe('PENDING/4/4');
      expect(after.dueIn).toBeGreaterThan(FOURTH_BACKOFF_S - 30);
      expect(after.dueIn).toBeLessThanOrEqual(FOURTH_BACKOFF_S);
    });

    it('FAILING CONTROL: a definer that also resets the failure count restarts the backoff', async () => {
      const signature = 'commerce.api_retry_obligation_now(uuid, character, uuid, text)';
      const original = adminSql(`SELECT pg_get_functiondef('${signature}'::regprocedure)`);
      const insert = 'INSERT INTO commerce.settlement_resolution_audit';
      expect(original).toContain(insert);
      adminSql(
        original.replace(
          insert,
          `UPDATE commerce.settlement_obligation SET consecutive_failures = 0 WHERE id = p_obligation_id;\n  ${insert}`,
        ),
      );
      try {
        const after = await retryUnderFault('reset');
        expect(after.state).toBe('PENDING/1/4');
        expect(after.dueIn).toBeLessThanOrEqual(5);
      } finally {
        adminSql(original);
      }
    });
  });

  describe('refusals write no audit row', () => {
    const plant = (o: { status: string; failures: number; ops?: string }): string => {
      const id = randomUUID();
      adminSql(`
        INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, reason_code, status, consecutive_failures, ops_resolution)
          VALUES ('${id}', 'p13r:${id}', 'CLOSE_ORDER', 'OPS', '${o.status}', ${String(o.failures)}, ${o.ops === undefined ? 'NULL' : `'${o.ops}'`})`);
      return id;
    };
    const ROWS = [
      { status: 'SUCCEEDED', failures: 0, refusal: 'NOT_OPEN' },
      { status: 'MANUAL_PAYOUT_REQUIRED', failures: 2, refusal: 'NOT_OPEN' },
      { status: 'MANUAL_PAYOUT_REQUIRED', failures: 2, ops: 'CLAIM_IN_PROGRESS', refusal: 'NOT_OPEN' },
      { status: 'PENDING', failures: 2, ops: 'CLAIM_IN_PROGRESS', refusal: 'ALREADY_CLAIMED' },
      { status: 'PENDING', failures: 0, refusal: 'NOT_IN_BACKOFF' },
    ] as const;

    it.each(ROWS)(
      '$status, $failures failure(s), claim $ops: $refusal by the route, by the rule and by the definer itself',
      async (row) => {
        const ops_ = 'ops' in row ? row.ops : undefined;
        const id = plant({
          status: row.status,
          failures: row.failures,
          ...(ops_ === undefined ? {} : { ops: ops_ }),
        });
        try {
          const r = await retryNow(id);
          expect([r.status, r.body['code'], r.body['detail']]).toEqual([409, 'STATE_CONFLICT', row.refusal]);
          expect(
            evaluateRetryNow({
              status: row.status,
              opsResolution: ops_ ?? null,
              consecutiveFailures: row.failures,
            }),
          ).toBe(row.refusal);
          await expect(definer(id, payload(id))).rejects.toThrow(row.refusal);
          expect(auditRows(id)).toBe(0);
        } finally {
          adminSql(`DELETE FROM commerce.settlement_obligation WHERE id = '${id}'`);
        }
      },
    );

    /** The definer alone, in a transaction that consumed a step-up signed over `signed`. */
    const definer = (
      id: string,
      signed: Record<string, unknown>,
      action = 'SETTLEMENT_RESOLVE',
      thenThrow?: string,
    ) =>
      inStepUpTx(
        ops.it$,
        ops.admin('SUPER_ADMIN'),
        action,
        async (tx, stored) => {
          await sql`SELECT commerce.api_retry_obligation_now(${stored.adminId}::uuid, ${stored.sha}::bpchar, ${id}::uuid, ${TICKET})`.execute(
            toKysely(tx.scope),
          );
          if (thenThrow !== undefined) throw new Error(thenThrow);
        },
        signed,
      );

    it('without a step-up, with one for another action, or with one signed for another obligation, the definer refuses (42501); an unknown obligation is 404', async () => {
      const id = plant({ status: 'PENDING', failures: 2 });
      try {
        const bare = await ops.post('OPS_MANAGER', path(id), payload(id));
        expect(bare.status).toBeGreaterThanOrEqual(400);
        const unsigned =
          await sql`SELECT commerce.api_retry_obligation_now(${ops.admin('SUPER_ADMIN').id}::uuid, ${'0'.repeat(64)}::bpchar, ${id}::uuid, ${TICKET})`
            .execute(ops.it$.db)
            .then(
              () => undefined,
              (e: unknown) => pgErrorCode(e),
            );
        expect(unsigned).toBe('42501');
        await expect(definer(id, payload(id), 'PROFILE_CORRECTION')).rejects.toThrow(
          'STEP_UP_NOT_CONSUMED_IN_TX',
        );
        await expect(definer(id, payload(randomUUID()))).rejects.toThrow('RETRY_NOW_PAYLOAD_MISMATCH');
        expect(
          (await ops.signed('STUDENT_SUPPORT', 'POST', path(id), 'SETTLEMENT_RESOLVE', payload(id))).status,
        ).toBe(403);
        expect(auditRows(id)).toBe(0);
        // control: the right signature passes (rolled back: the audit is append-only)
        await expect(definer(id, payload(id), 'SETTLEMENT_RESOLVE', 'IT_ROLLBACK')).rejects.toThrow(
          'IT_ROLLBACK',
        );
      } finally {
        adminSql(`DELETE FROM commerce.settlement_obligation WHERE id = '${id}'`);
      }
      expect((await retryNow(randomUUID())).status).toBe(404);
    });

    it('each settlement route refuses the other one’s action, and a retry needs a ticket', async () => {
      const id = plant({ status: 'PENDING', failures: 2 });
      try {
        const wrongRoute = await ops.signed(
          'OPS_MANAGER',
          'POST',
          path(id, 'resolve'),
          'SETTLEMENT_RESOLVE',
          payload(id),
        );
        expect([wrongRoute.status, wrongRoute.body['detail']]).toEqual([400, 'RETRY_NOW_HAS_ITS_OWN_ROUTE']);
        for (const over of [
          { ticket_ref: null },
          { action: 'CLAIM', note_code: 'CLAIM_FOR_WIRE_EXECUTION' },
          { note_code: 'CLAIM_FOR_WIRE_EXECUTION' },
          { payee_verified_same_as_payer: true },
        ])
          expect((await retryNow(id, over)).status, JSON.stringify(over)).toBe(400);
        expect(auditRows(id)).toBe(0);
      } finally {
        adminSql(`DELETE FROM commerce.settlement_obligation WHERE id = '${id}'`);
      }
    });
  });
});
