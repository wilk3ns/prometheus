import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { traceScenario } from '../../../packages/db/test/tx-trace.js';
import { openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { defineOpsGuardScenarios, type OpsGuardScenario } from './support/commerce-tx-guard-suite.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { M3Fixtures } from './support/m3-fixtures.js';
import { hex64 } from './support/money-fixtures.js';
import { restoreRolePermissions } from './support/step-up-it.js';

/**
 * [ADR-S-T8-14][ENG-T8 P2, A1 M-3] The structural guard over the four ops-plane money flows, driven as the real `ops_api_server` login (no `app_core`): the manual refund's own approval, the
 * settlement obligation resolve (with the credit release of a repaid FULL_REFUND), the dispute-swap unlock and the sibling-hold release. These are the flows that lock through the
 * `commerce.api_lock_*` definers; the baselines pin their statements, so a lock added, moved or sent in the direct form is a reviewed diff.
 */
describe('[ADR-S-T8-14][T8 P2] ops-plane money flows (structural guard)', () => {
  let h: RouteHarness;
  let clock: string;
  const fx = new M3Fixtures();
  const base = '/api/v1/admin';
  const q = (text: string): string => adminSql(text);
  const REASON = 'checked with the family by phone: they are siblings on one card';
  const budget = { maxStatementsPerTx: 60, maxTxs: 4, growth: [] } as const;

  beforeAll(async () => {
    clock = fileClock();
    h = await openRouteHarness({
      payments: {
        listDisputes: () => Promise.resolve([] as never),
        listRefunds: () => Promise.resolve([] as never),
      },
    });
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
  });
  afterAll(async () => {
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    retireStateSince(clock);
    await h?.close();
  });

  const settlePayload = (obligationId: string, action: 'CLAIM' | 'SETTLE'): Record<string, unknown> => ({
    obligation_id: obligationId,
    action,
    resolution: action === 'SETTLE' ? 'PAID_MANUALLY' : null,
    external_ref: action === 'SETTLE' ? 'wise:123456789' : null,
    note_code: action === 'SETTLE' ? 'BANK_TRANSFER_CONFIRMED_BY_FINANCE' : 'CLAIM_FOR_WIRE_EXECUTION',
    ticket_ref: null,
    payee_verified_same_as_payer: action === 'SETTLE',
  });

  const scenarios: OpsGuardScenario[] = [
    {
      name: 'ops-manual-refund-self-approval',
      budget,
      run: async () => {
        const order = fx.order();
        const p = {
          request_id: randomUUID(),
          order_id: order,
          amount_eur_cents: 5_000,
          reason_code: 'TECH_FAILURE_VOICE_OR_VAULT',
        };
        const { value, txs, dropped } = await traceScenario(() =>
          h.signed('SUPER_ADMIN', 'POST', `${base}/orders/${order}/refund`, 'MANUAL_REFUND_REQUEST', p),
        );
        expect(value.status, JSON.stringify(value.body)).toBe(201);
        return { txs, dropped };
      },
    },
    {
      name: 'ops-obligation-settle-credit-release',
      budget,
      run: async () => {
        const applicant = fx.applicant();
        const pi = `pi_it_${randomUUID().replaceAll('-', '')}`;
        const orderId = fx.order({ status: 'FAILED', applicantId: applicant, pi });
        const { obligationId } = fx.manualPayout({ orderId, pi, kind: 'FULL_REFUND' });
        const claim = await h.signed(
          'SUPER_ADMIN',
          'POST',
          `${base}/settlement-obligations/${obligationId}/resolve`,
          'SETTLEMENT_RESOLVE',
          settlePayload(obligationId, 'CLAIM'),
        );
        expect(claim.status, JSON.stringify(claim.body)).toBe(200);
        const { value, txs, dropped } = await traceScenario(() =>
          h.signed(
            'SUPER_ADMIN',
            'POST',
            `${base}/settlement-obligations/${obligationId}/resolve`,
            'SETTLEMENT_RESOLVE',
            settlePayload(obligationId, 'SETTLE'),
          ),
        );
        expect(value.status, JSON.stringify(value.body)).toBe(200);
        expect(value.body['credits_released']).toBe(true);
        q(
          `DELETE FROM apps.due_timer WHERE target_id IN (SELECT id FROM commerce.settlement_obligation WHERE dedupe_key = 'mail:failed-refund:${obligationId}')`,
        );
        return { txs, dropped };
      },
    },
    {
      name: 'ops-dispute-swap-unlock',
      budget,
      run: async () => {
        const s = fx.student();
        const app = fx.application(s.id);
        const id = randomUUID();
        q(
          `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status, dispute_status, chargeback_activated_at)
             VALUES ('${id}', 'dispute:${id}', 'DISPUTE', '${app.orderId}', 'IT_T8', 'SUCCEEDED', 'won', now())`,
        );
        const { value, txs, dropped } = await traceScenario(() =>
          h.post('OPS_MANAGER', `${base}/applications/${app.id}/unlock-dispute-swap`, {
            note_code: 'STUDENT_REQUEST',
          }),
        );
        expect(value.status, JSON.stringify(value.body)).toBe(200);
        expect(value.body).toEqual({ application_id: app.id, cleared: 1 });
        return { txs, dropped };
      },
    },
    {
      name: 'ops-sibling-hold-release',
      budget,
      run: async () => {
        const card = hex64();
        const referrer = fx.applicant();
        fx.signal(referrer, card, hex64());
        const referee = fx.applicant();
        fx.signal(referee, card, hex64());
        const order = fx.order({ applicantId: referee, season: 'S2026' });
        fx.heldReward(referrer, order);
        const { value, txs, dropped } = await traceScenario(() =>
          h.signed(
            'OPS_MANAGER',
            'POST',
            `${base}/orders/${order}/resolve-sibling-hold`,
            'SIBLING_CARD_OVERRIDE',
            { order_id: order, reason: REASON },
          ),
        );
        expect(value.status, JSON.stringify(value.body)).toBe(200);
        expect(value.body).toEqual({ order_id: order, released: 1 });
        q(`DELETE FROM ops.sibling_card_override WHERE order_id = '${order}'`);
        return { txs, dropped };
      },
    },
  ];
  defineOpsGuardScenarios(scenarios);
});
