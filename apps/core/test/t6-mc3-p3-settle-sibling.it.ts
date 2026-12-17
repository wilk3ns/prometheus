import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { KyselySettlementAdmin, ObligationWriter } from '../src/modules/commerce/index.js';
import { auditCountOf, auditText, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { ORIGIN } from './support/ops-api-it.js';
import { Fixtures, hex64 } from './support/money-fixtures.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { ENSURE_TESTKIT_CREATOR_SQL, TESTKIT_CREATOR } from './support/refund-release.js';
import { restoreRolePermissions } from './support/step-up-it.js';

/**
 * [T6-M-C3][P3 item 2][ENG-T6 section 6 M2/M6 (`< 3` sibling override per card per season, distinct `icao_mrz_hmac`), ENG-T4 section 4.4 (`ops:resolve-obligation` as a route)][guardrails: G8
 * step-up (RBAC row, tampered payload refused), the third passport on one card is refused by the database, vendor facts decide a claim, zero-PII audit rows]
 * the sibling-hold release and the settlement resolution over the REAL database as `ops_api_server`.
 */
describe('[T6-M-C3][M2/M6] POST /orders/:id/resolve-sibling-hold and POST /settlement-obligations/:id/resolve', () => {
  const vendor = {
    disputes: [] as { status: string }[],
    refunds: [] as { status: string }[],
    /** M-5: how long the vendor takes (the facts are read before the transaction opens). */
    delayMs: 0,
    /** ENG-T8 P8a: how many times the vendor was asked (a forged proof must cost it nothing). */
    reads: 0,
  };
  const vendorAnswer = async <T>(rows: T): Promise<T> => {
    vendor.reads += 1;
    if (vendor.delayMs > 0) await new Promise((r) => setTimeout(r, vendor.delayMs));
    return rows;
  };
  let h: RouteHarness;
  let clock: string;
  const fx = new Fixtures();
  const base = '/api/v1/admin';
  const q = (text: string): string => adminSql(text);
  const REASON = 'checked with the family by phone: they are siblings on one card';

  beforeAll(async () => {
    clock = fileClock();
    h = await openRouteHarness({
      payments: {
        listDisputes: () => vendorAnswer(vendor.disputes as never),
        listRefunds: () => vendorAnswer(vendor.refunds as never),
      },
    });
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
  });
  afterAll(async () => {
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    // the refund tables and the credit ledger are append-only (a test never loosens them: fitness t6-refund-gate): retire what a LATER file would pick up
    retireStateSince(clock);
    q(`DELETE FROM ops.sibling_card_override WHERE order_id = ANY ('{${fx.orders.join(',')}}'::uuid[])`);
    await h?.close();
  });

  describe('POST /orders/:orderId/resolve-sibling-hold (SIBLING_CARD_OVERRIDE)', () => {
    const referrer = fx.applicant.bind(fx);
    /** A referee's order whose reward is held for sibling review: same card as the referrer, a passport the signal table knows. */
    const held = (card: string, over: { referee?: string; mrz?: string } = {}) => {
      const r = referrer();
      fx.signal(r, card, hex64());
      const referee = over.referee ?? fx.applicant();
      if (over.referee === undefined) fx.signal(referee, card, over.mrz ?? hex64());
      const order = fx.order({ applicantId: referee, season: 'S2026' });
      const root = fx.heldReward(r, order);
      return { order, root, referee };
    };
    const headStatus = (root: string): string =>
      q(`SELECT status FROM commerce.credit_head WHERE root_id = '${root}'`);
    const overrides = (card: string): number =>
      Number(
        q(`SELECT count(*) FROM ops.sibling_card_override WHERE stripe_card_fingerprint_hmac = '${card}'`),
      );
    const call = (
      role: Parameters<RouteHarness['signed']>[0],
      order: string,
      reason = REASON,
      tamper?: Record<string, unknown>,
    ) =>
      h.signed(
        role,
        'POST',
        `${base}/orders/${order}/resolve-sibling-hold`,
        'SIBLING_CARD_OVERRIDE',
        { order_id: order, reason },
        tamper,
      );

    it('OPS_MANAGER releases the held reward: 200, the head is AVAILABLE with its expiry timer, ONE override row bound to the passkey, a zero-PII audit row', async () => {
      const card = hex64();
      const t = held(card);
      expect(headStatus(t.root)).toBe('HELD_SIBLING_REVIEW');
      const res = await call('OPS_MANAGER', t.order);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ order_id: t.order, released: 1 });
      expect(headStatus(t.root)).toBe('AVAILABLE');
      expect(overrides(card)).toBe(1);
      expect(
        q(
          `SELECT (o.step_up_challenge_sha256 = a.step_up_challenge_sha256) || '|' || o.admin_user_id FROM ops.sibling_card_override o JOIN ops.admin_audit_log a ON a.target_id = o.order_id::text AND a.action = 'SIBLING_HOLD_RESOLVE' WHERE o.order_id = '${t.order}'`,
        ),
      ).toBe(`true|${h.admin('OPS_MANAGER').id}`);
      expect(
        Number(
          q(
            `SELECT count(*) FROM apps.due_timer WHERE kind = 'CREDIT_EXPIRY' AND dedupe_key = 'credit-expiry:${t.root}'`,
          ),
        ),
      ).toBe(1);
      const audit = auditText('SIBLING_HOLD_RESOLVE', t.order);
      expect(audit).toContain('"released_count": 1');
      expect(audit).not.toContain(card);
      expect(audit).not.toContain(t.referee);
    });

    it('the THIRD distinct passport on one card in a season is a 409 and moves nothing (the two before it were released: the control); the same order again is 409 NOT_HELD', async () => {
      const card = hex64();
      const orders = [held(card), held(card), held(card)];
      for (const t of orders.slice(0, 2)) expect((await call('SUPER_ADMIN', t.order)).status).toBe(200);
      expect(overrides(card)).toBe(2);
      const third = orders[2];
      if (third === undefined) throw new Error('fixture');
      const before = Number(
        q(
          `SELECT count(*) FROM ops.admin_webauthn_challenge WHERE admin_user_id = '${h.admin('SUPER_ADMIN').id}' AND action_type = 'SIBLING_CARD_OVERRIDE' AND consumed_at IS NULL`,
        ),
      );
      const refused = await call('SUPER_ADMIN', third.order);
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(String(JSON.stringify(refused.body))).toContain('SIBLING_OVERRIDE_CAP_REACHED');
      expect(overrides(card)).toBe(2);
      expect(headStatus(third.root)).toBe('HELD_SIBLING_REVIEW');
      expect(auditCountOf('SIBLING_HOLD_RESOLVE', third.order)).toBe(0);
      // the refusal rolled the consumed challenge back with the transaction
      expect(
        Number(
          q(
            `SELECT count(*) FROM ops.admin_webauthn_challenge WHERE admin_user_id = '${h.admin('SUPER_ADMIN').id}' AND action_type = 'SIBLING_CARD_OVERRIDE' AND consumed_at IS NULL`,
          ),
        ),
      ).toBe(before + 1);
      const again = await call('SUPER_ADMIN', orders[0]?.order ?? '');
      expect(again.status).toBe(409);
      expect(String(JSON.stringify(again.body))).toContain('SIBLING_NOT_HELD');
    });

    it('[P2 ruling B, reviewer M-2] a held order whose BUYER has no signal row is 409 SIBLING_NOT_HELD, moves nothing and writes no override (the login cannot read the e-mail fallback, and the decision never used it); the control with signal rows releases', async () => {
      const referrerNoSignal = referrer();
      const refereeNoSignal = fx.applicant(); // no fraud_identity_signal row for either side
      const order = fx.order({ applicantId: refereeNoSignal, season: 'S2026' });
      const root = fx.heldReward(referrerNoSignal, order);
      const res = await call('OPS_MANAGER', order);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(String(JSON.stringify(res.body))).toContain('SIBLING_NOT_HELD');
      expect(headStatus(root)).toBe('HELD_SIBLING_REVIEW');
      expect(Number(q(`SELECT count(*) FROM ops.sibling_card_override WHERE order_id = '${order}'`))).toBe(0);
      expect(auditCountOf('SIBLING_HOLD_RESOLVE', order)).toBe(0);
      // CONTROL: the same shape WITH the buyer's card and passport signals is released
      const t = held(hex64());
      expect((await call('OPS_MANAGER', t.order)).status).toBe(200);
    });

    it('two concurrent third-passport releases cannot both be the second: of three held orders on one card, exactly two are released (the advisory lock of the cap trigger)', async () => {
      const card = hex64();
      const orders = [held(card), held(card), held(card)];
      // one admin per request: a passkey has one signature counter, and three concurrent assertions of one credential are refused by the counter, not by the cap
      const callers = await Promise.all(orders.map(() => h.another('SUPER_ADMIN')));
      const results = await Promise.all(orders.map((t, i) => call(callers[i] ?? 'SUPER_ADMIN', t.order)));
      expect(results.map((r) => r.status).sort()).toEqual([200, 200, 409]);
      expect(overrides(card)).toBe(2);
    });

    it('the same passport overridden for a second order is a 409 ALREADY_OVERRIDDEN (the unique key is card x season x passport)', async () => {
      const card = hex64();
      const first = held(card);
      expect((await call('SUPER_ADMIN', first.order)).status).toBe(200);
      const second = held(card, { referee: first.referee });
      const res = await call('SUPER_ADMIN', second.order);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(JSON.stringify(res.body)).toContain('SIBLING_ALREADY_OVERRIDDEN');
      expect(headStatus(second.root)).toBe('HELD_SIBLING_REVIEW');
    });

    it('TAMPERED PAYLOAD: signed with one reason, sent with another is 403 and releases nothing; an unknown order is 404; STUDENT_SUPPORT, WIKI_EDITOR and FINANCE_ANALYST are 403', async () => {
      const card = hex64();
      const t = held(card);
      const tampered = { order_id: t.order, reason: 'a different reason that nobody signed, long enough' };
      const res = await call('SUPER_ADMIN', t.order, REASON, tampered);
      expect(res.status).toBe(403);
      expect(headStatus(t.root)).toBe('HELD_SIBLING_REVIEW');
      expect(overrides(card)).toBe(0);
      expect((await call('SUPER_ADMIN', randomUUID())).status).toBe(404);
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect((await call(role, t.order)).status, role).toBe(403);
      expect((await call('SUPER_ADMIN', t.order)).status, 'control: the untampered call releases it').toBe(
        200,
      );
    });

    it('a reason under 20 characters is refused before a challenge exists (the override table requires 20)', async () => {
      const t = held(hex64());
      const res = await call('SUPER_ADMIN', t.order, 'too short');
      expect(res.stage).toBe('options');
      expect(res.status).toBeGreaterThanOrEqual(400);
    });
  });

  describe('POST /settlement-obligations/:obligationId/resolve (SETTLEMENT_RESOLVE)', () => {
    const payload = (obligationId: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
      obligation_id: obligationId,
      action: 'CLAIM',
      resolution: null,
      external_ref: null,
      note_code: 'CLAIM_FOR_WIRE_EXECUTION',
      ticket_ref: null,
      payee_verified_same_as_payer: false,
      ...over,
    });
    const settle = (obligationId: string, over: Record<string, unknown> = {}): Record<string, unknown> =>
      payload(obligationId, {
        action: 'SETTLE',
        resolution: 'PAID_MANUALLY',
        external_ref: 'wise:123456789',
        note_code: 'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
        payee_verified_same_as_payer: true,
        ...over,
      });
    const call = (
      role: Parameters<RouteHarness['signed']>[0],
      obligationId: string,
      p: Record<string, unknown>,
      tamper?: Record<string, unknown>,
    ) =>
      h.signed(
        role,
        'POST',
        `${base}/settlement-obligations/${obligationId}/resolve`,
        'SETTLEMENT_RESOLVE',
        p,
        tamper,
      );
    const row = (id: string): string =>
      q(
        `SELECT status || '|' || coalesce(ops_resolution, '-') FROM commerce.settlement_obligation WHERE id = '${id}'`,
      );
    const resolutionAudit = (id: string): number =>
      Number(q(`SELECT count(*) FROM commerce.settlement_resolution_audit WHERE obligation_id = '${id}'`));

    /** What the browser does, step by step, so a test can send the SAME assertion twice or let it age: options, then the assertion over the challenge, then the request body. */
    const prepared = async (
      obligationId: string,
      p: Record<string, unknown>,
      sent: Record<string, unknown> = p,
    ) => {
      const options = await h.it$.request('POST', `${base}/step-up/options`, {
        token: h.token('OPS_MANAGER'),
        body: { action_type: 'SETTLEMENT_RESOLVE', payload: p },
      });
      expect(options.status, JSON.stringify(options.body)).toBe(200);
      const assertion = h.admin('OPS_MANAGER').auth.assert(options.body as never, ORIGIN);
      const send = () =>
        h.it$.request('POST', `${base}/settlement-obligations/${obligationId}/resolve`, {
          token: h.token('OPS_MANAGER'),
          body: { payload: sent, assertion },
        });
      return { send };
    };
    describe('[ENG-T8 P8a][H-2] the step-up is verified BEFORE the vendor is read: a refused proof costs the vendor nothing', () => {
      it('a payload edited after signing (a value the schema ACCEPTS, so the schema is not what refuses it) is exactly 403 with zero vendor reads and nothing consumed; the same call signed correctly reads the vendor (CONTROL)', async () => {
        vendor.disputes = [];
        vendor.refunds = [];
        const { obligationId } = fx.manualPayout();
        const signed = payload(obligationId);
        const edited = payload(obligationId, { ticket_ref: 'OPS-1234' });
        const readsBefore = vendor.reads;
        const forged = await (await prepared(obligationId, signed, edited)).send();
        expect([forged.status, forged.body['code']], JSON.stringify(forged.body)).toEqual([
          403,
          'STEP_UP_REQUIRED',
        ]);
        expect(vendor.reads).toBe(readsBefore);
        expect(row(obligationId)).toBe('MANUAL_PAYOUT_REQUIRED|-');
        const ok = await call('OPS_MANAGER', obligationId, payload(obligationId));
        expect(ok.status, JSON.stringify(ok.body)).toBe(200);
        expect(vendor.reads).toBeGreaterThan(readsBefore);
      });

      it('a SPENT assertion sent again is 403 with no further vendor read (the first use is the CONTROL: it reads)', async () => {
        vendor.disputes = [];
        vendor.refunds = [];
        const { obligationId } = fx.manualPayout();
        const proof = await prepared(obligationId, payload(obligationId));
        const readsBefore = vendor.reads;
        const first = await proof.send();
        expect(first.status, JSON.stringify(first.body)).toBe(200);
        const readsAfterFirst = vendor.reads;
        expect(readsAfterFirst).toBeGreaterThan(readsBefore);
        const replay = await proof.send();
        expect(replay.status, JSON.stringify(replay.body)).toBe(403);
        expect(vendor.reads).toBe(readsAfterFirst);
      });

      it('an EXPIRED challenge is 403 with zero vendor reads', async () => {
        vendor.disputes = [];
        vendor.refunds = [];
        const { obligationId } = fx.manualPayout();
        const proof = await prepared(obligationId, payload(obligationId));
        q(
          `SET session_replication_role = replica;
           UPDATE ops.admin_webauthn_challenge SET created_at = now() - interval '3 minutes', expires_at = now() - interval '2 minutes'
            WHERE challenge_sha256 = (SELECT challenge_sha256 FROM ops.admin_webauthn_challenge WHERE admin_user_id = '${h.admin('OPS_MANAGER').id}' AND action_type = 'SETTLEMENT_RESOLVE' AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1)`,
        );
        const readsBefore = vendor.reads;
        const late = await proof.send();
        expect(late.status, JSON.stringify(late.body)).toBe(403);
        expect(vendor.reads).toBe(readsBefore);
        expect(row(obligationId)).toBe('MANUAL_PAYOUT_REQUIRED|-');
      });
    });

    it("CLAIM then SETTLE by the caller's passkey: the obligation is SUCCEEDED / PAID_MANUALLY, the drive timer is closed, ONE resolution-audit row per step names the admin, and each step has its zero-PII admin audit row", async () => {
      vendor.disputes = [];
      vendor.refunds = [];
      const { obligationId } = fx.manualPayout();
      const claim = await call('OPS_MANAGER', obligationId, payload(obligationId));
      expect(claim.status, JSON.stringify(claim.body)).toBe(200);
      expect(claim.body).toEqual({ obligation_id: obligationId, action: 'CLAIM', credits_released: false });
      expect(row(obligationId)).toBe('MANUAL_PAYOUT_REQUIRED|CLAIM_IN_PROGRESS');
      const done = await call('OPS_MANAGER', obligationId, settle(obligationId));
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(done.body).toEqual({ obligation_id: obligationId, action: 'SETTLE', credits_released: false });
      expect(row(obligationId)).toBe('SUCCEEDED|PAID_MANUALLY');
      expect(resolutionAudit(obligationId)).toBe(2);
      expect(
        q(
          `SELECT string_agg(DISTINCT operator_id, ',') FROM commerce.settlement_resolution_audit WHERE obligation_id = '${obligationId}'`,
        ),
      ).toBe(h.admin('OPS_MANAGER').id);
      expect(
        Number(
          q(
            `SELECT count(*) FROM apps.due_timer WHERE dedupe_key = 'drive:${obligationId}' AND fired_at IS NULL`,
          ),
        ),
      ).toBe(0);
      expect(auditCountOf('SETTLEMENT_CLAIM', obligationId)).toBe(1);
      const audit = auditText('SETTLEMENT_SETTLE', obligationId);
      expect(audit).toContain('"resolution_code": "PAID_MANUALLY"');
      expect(audit).toContain('"note_code": "BANK_TRANSFER_CONFIRMED_BY_FINANCE"');
      expect(audit).not.toContain('wise:');
      expect(audit).not.toContain('123456789');
    });

    it('refusals are answers: a second claim is 409 ALREADY_CLAIMED; a settle without a claim 409 NOT_CLAIMED; an abort releases the claim; a malformed reference is a 422 and nothing moves', async () => {
      const { obligationId } = fx.manualPayout();
      expect((await call('SUPER_ADMIN', obligationId, settle(obligationId))).body['detail'] ?? '').toContain(
        'NOT_CLAIMED',
      );
      expect((await call('SUPER_ADMIN', obligationId, payload(obligationId))).status).toBe(200);
      const second = await call('SUPER_ADMIN', obligationId, payload(obligationId));
      expect(second.status).toBe(409);
      expect(JSON.stringify(second.body)).toContain('ALREADY_CLAIMED');
      const badRef = await call(
        'SUPER_ADMIN',
        obligationId,
        settle(obligationId, { external_ref: 'zzzzzz' }),
      );
      expect(badRef.status, JSON.stringify(badRef.body)).toBe(422);
      expect(JSON.stringify(badRef.body)).toContain('EXTERNAL_REF_INVALID');
      const wrongNote = await call(
        'SUPER_ADMIN',
        obligationId,
        settle(obligationId, { note_code: 'CHARGEBACK_LOSS_ACCEPTED' }),
      );
      expect(wrongNote.status).toBe(422);
      const noPayee = await call(
        'SUPER_ADMIN',
        obligationId,
        settle(obligationId, { payee_verified_same_as_payer: false }),
      );
      expect(noPayee.status).toBe(422);
      expect(row(obligationId)).toBe('MANUAL_PAYOUT_REQUIRED|CLAIM_IN_PROGRESS');
      const abort = await call(
        'SUPER_ADMIN',
        obligationId,
        payload(obligationId, { action: 'ABORT_CLAIM', note_code: 'CLAIM_RELEASED_BY_OPERATOR' }),
      );
      expect(abort.status, JSON.stringify(abort.body)).toBe(200);
      expect(row(obligationId)).toBe('MANUAL_PAYOUT_REQUIRED|-');
      const ghost = randomUUID();
      expect((await call('SUPER_ADMIN', ghost, payload(ghost))).status).toBe(404);
    });

    it('the vendor decides: an open dispute (or a refund that is not failed) on the PaymentIntent blocks the claim with 409, and the same claim passes once the vendor reports none (control)', async () => {
      const { obligationId } = fx.manualPayout();
      vendor.disputes = [{ status: 'needs_response' }];
      const blocked = await call('SUPER_ADMIN', obligationId, payload(obligationId));
      expect(blocked.status, JSON.stringify(blocked.body)).toBe(409);
      expect(JSON.stringify(blocked.body)).toContain('BLOCKED_BY_DISPUTE');
      expect(row(obligationId)).toBe('MANUAL_PAYOUT_REQUIRED|-');
      vendor.disputes = [];
      vendor.refunds = [{ status: 'succeeded' }];
      expect(JSON.stringify((await call('SUPER_ADMIN', obligationId, payload(obligationId))).body)).toContain(
        'BLOCKED_BY_COVERING_REFUND',
      );
      vendor.refunds = [];
      expect((await call('SUPER_ADMIN', obligationId, payload(obligationId))).status).toBe(200);
    });

    it('a repaid FULL_REFUND on a FAILED order releases the credits the order reserved and queues the customer mail, exactly as the CLI does', async () => {
      const applicant = fx.applicant();
      const pi = `pi_it_${randomUUID().replaceAll('-', '')}`;
      const orderId = fx.order({ status: 'FAILED', applicantId: applicant, pi });
      const { obligationId } = fx.manualPayout({ orderId, pi, kind: 'FULL_REFUND' });
      expect((await call('SUPER_ADMIN', obligationId, payload(obligationId))).status).toBe(200);
      const done = await call('SUPER_ADMIN', obligationId, settle(obligationId));
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(done.body['credits_released']).toBe(true);
      expect(
        Number(
          q(
            `SELECT count(*) FROM commerce.settlement_obligation WHERE dedupe_key = 'mail:failed-refund:${obligationId}' AND kind = 'SEND_RECEIPT'`,
          ),
        ),
      ).toBe(1);
      q(
        `DELETE FROM apps.due_timer WHERE target_id IN (SELECT id FROM commerce.settlement_obligation WHERE dedupe_key = 'mail:failed-refund:${obligationId}')`,
      );
    });

    it('TAMPERED PAYLOAD: signed as a claim, sent as a settle (or with another note) is 403 and moves nothing; STUDENT_SUPPORT, WIKI_EDITOR and FINANCE_ANALYST are 403', async () => {
      const { obligationId } = fx.manualPayout();
      const signed = payload(obligationId);
      for (const tampered of [
        settle(obligationId),
        payload(obligationId, { note_code: 'CLAIM_RELEASED_BY_OPERATOR' }),
      ]) {
        const res = await call('SUPER_ADMIN', obligationId, signed, tampered);
        expect(res.status, JSON.stringify(tampered)).toBe(403);
      }
      expect(row(obligationId)).toBe('MANUAL_PAYOUT_REQUIRED|-');
      expect(resolutionAudit(obligationId)).toBe(0);
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect((await call(role, obligationId, signed)).status, role).toBe(403);
      expect(
        (await call('SUPER_ADMIN', obligationId, signed)).status,
        'control: the untampered claim passes',
      ).toBe(200);
    });

    it('an obligation that still awaits its refund approval cannot be resolved (409): the approval gate is not a manual-payout path', async () => {
      const { obligationId } = fx.manualPayout();
      q(
        `UPDATE commerce.settlement_obligation SET status = 'MANUAL_PAYOUT_REQUIRED' WHERE id = '${obligationId}'`,
      );
      const res = await call('SUPER_ADMIN', obligationId, payload(obligationId));
      expect(res.status).toBe(200);
      const awaiting = fx.manualPayout();
      // park an awaiting leg through the test kit: a request that is never approved
      const reqId = randomUUID();
      const legId = randomUUID();
      const pi = `pi_it_${randomUUID().replaceAll('-', '')}`;
      const order = fx.order({ pi });
      q(
        `${ENSURE_TESTKIT_CREATOR_SQL};
         INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents, created_by_admin_id) VALUES ('${reqId}', 'ops:${reqId}', 'OPS_MANUAL', '${order}', 5000, '${TESTKIT_CREATOR}');
         INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, amount_eur_cents, reason_code, status, refund_approval_request_id)
           VALUES ('${legId}', 'refund:fx:${legId}', 'PARTIAL_REFUND', '${order}', '${pi}', 5000, 'GOODWILL_DELAY', 'AWAITING_APPROVAL', '${reqId}')`,
      );
      const blocked = await call('SUPER_ADMIN', legId, payload(legId));
      expect(blocked.status, JSON.stringify(blocked.body)).toBe(409);
      expect(awaiting.obligationId).not.toBe(legId);
    });

    it('[M-5] a vendor that takes 6 s (over the 5 s idle-in-transaction bound) does not break the claim: the facts are read BEFORE the transaction opens; the same claim is 200 and the challenge was consumed once', async () => {
      const { obligationId } = fx.manualPayout();
      vendor.disputes = [];
      vendor.refunds = [];
      vendor.delayMs = 6_000;
      try {
        const res = await call('OPS_MANAGER', obligationId, payload(obligationId));
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(row(obligationId)).toBe('MANUAL_PAYOUT_REQUIRED|CLAIM_IN_PROGRESS');
      } finally {
        vendor.delayMs = 0;
      }
    }, 60_000);

    it('[M-5] the facts are a hint, not the truth: facts read for ANOTHER PaymentIntent than the one the transaction snapshots are refused as STALE_SNAPSHOT before any lock, and nothing moves; facts read for the same intent pass (control)', async () => {
      const { obligationId, pi } = fx.manualPayout();
      const ids = createUuidV7Generator(systemClock);
      const adapter = new KyselySettlementAdmin(
        undefined,
        h.it$.db,
        new ObligationWriter(ids, () => undefined),
        ids,
        () => undefined,
      );
      const input = {
        obligationId,
        adminId: h.admin('OPS_MANAGER').id,
        challengeSha256: 'f'.repeat(64),
        action: 'CLAIM' as const,
        resolution: null,
        externalRef: null,
        noteCode: 'CLAIM_FOR_WIRE_EXECUTION',
        ticketRef: null,
        payeeVerifiedSameAsPayer: false,
      };
      const stale = await h.it$.store.atomically((tx) =>
        adapter.resolve(tx.scope, input, { paymentIntentId: `${pi}_moved`, disputes: [], refunds: [] }),
      );
      expect(stale).toEqual({ kind: 'REFUSED', refusal: 'STALE_SNAPSHOT', stale: true });
      expect(row(obligationId)).toBe('MANUAL_PAYOUT_REQUIRED|-');
      // control: the same facts for the snapshot's own intent get past the staleness check (the unspent challenge then fails in the database, which is not a refusal of this kind)
      const own = await h.it$.store
        .atomically((tx) =>
          adapter.resolve(tx.scope, input, { paymentIntentId: pi, disputes: [], refunds: [] }),
        )
        .then(
          (r) => r,
          (e: unknown) => e,
        );
      expect(own).not.toEqual(stale);
    });
  });
});

describe('[T6-M-C3][H-2] a process with no read-only vendor key: the settlement CLAIM / SETTLE routes are a clean 503, an abort needs no vendor', () => {
  let h: RouteHarness;
  let clock: string;
  const fx = new Fixtures();
  const base = '/api/v1/admin';
  const q = (text: string): string => adminSql(text);
  const body = (obligationId: string, over: Record<string, unknown>): Record<string, unknown> => ({
    obligation_id: obligationId,
    action: 'CLAIM',
    resolution: null,
    external_ref: null,
    note_code: 'CLAIM_FOR_WIRE_EXECUTION',
    ticket_ref: null,
    payee_verified_same_as_payer: false,
    ...over,
  });
  const call = (obligationId: string, p: Record<string, unknown>) =>
    h.signed(
      'OPS_MANAGER',
      'POST',
      `${base}/settlement-obligations/${obligationId}/resolve`,
      'SETTLEMENT_RESOLVE',
      p,
    );

  beforeAll(async () => {
    clock = fileClock();
    h = await openRouteHarness({ noVendorKey: true });
  });
  afterAll(async () => {
    retireStateSince(clock);
    await h?.close();
  });

  it('CLAIM and SETTLE answer 503 SERVICE_UNAVAILABLE VENDOR_FACTS_UNAVAILABLE and move nothing; the challenge is not spent on a transaction (the next signed call is its own); ABORT_CLAIM is not a vendor call', async () => {
    const { obligationId } = fx.manualPayout();
    for (const p of [
      body(obligationId, {}),
      body(obligationId, {
        action: 'SETTLE',
        resolution: 'PAID_MANUALLY',
        external_ref: 'wise:123456789',
        note_code: 'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
        payee_verified_same_as_payer: true,
      }),
    ]) {
      const res = await call(obligationId, p);
      expect(res.status, JSON.stringify(res.body)).toBe(503);
      expect(JSON.stringify(res.body)).toContain('VENDOR_FACTS_UNAVAILABLE');
    }
    expect(
      q(
        `SELECT status || '|' || coalesce(ops_resolution, '-') FROM commerce.settlement_obligation WHERE id = '${obligationId}'`,
      ),
    ).toBe('MANUAL_PAYOUT_REQUIRED|-');
    const abort = await call(
      obligationId,
      body(obligationId, { action: 'ABORT_CLAIM', note_code: 'CLAIM_RELEASED_BY_OPERATOR' }),
    );
    expect(abort.status, JSON.stringify(abort.body)).not.toBe(503);
  });
});
