import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { connectAs, pgErrorCode, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { SoftAuthenticator } from '@prometheus/infra-adapters/testing';
import { FieldDigester, appendVatEvidenceIn } from '../src/modules/compliance/index.js';
import { asMigrator } from './support/migrator-sql.js';
import { auditCountOf, auditText, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { Fixtures } from './support/money-fixtures.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { restoreRolePermissions } from './support/step-up-it.js';

/**
 * [T6-M-C3][P3 item 2][ENG-T6 section 6 M2/M6, architect RBAC-MATRIX 2c and 4.3][guardrails: G8 step-up (RBAC row per route, tampered payload refused), FO-T6-1 / founder
 * 2026-12-10 manual refund is its own approval within the creator's authority (docs/08 L57), U-6 promo discount pinned, zero-PII audit rows]
 * the manual refund, the promo mint, the order PII redaction and the mail resend over the REAL database as `ops_api_server`. Every step-up route has its failing control: a
 * payload that is signed for one thing and sent as another is refused (403) and leaves no row.
 */
describe('[T6-M-C3][M2/M6] POST /orders/:id/refund, /promos, /orders/:id/pii-redact, /settlement-obligations/:id/mail-resend', () => {
  let h: RouteHarness;
  let appDb: Database;
  let digester: FieldDigester;
  let clock: string;
  const fx = new Fixtures();
  const base = '/api/v1/admin';
  const q = (text: string): string => adminSql(text);
  const refundPayload = (orderId: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    request_id: randomUUID(),
    order_id: orderId,
    amount_eur_cents: 5_000,
    reason_code: 'TECH_FAILURE_VOICE_OR_VAULT',
    ...over,
  });
  const requestRow = (id: string): string =>
    q(
      `SELECT coalesce((SELECT status || '|' || coalesce(approver_role, '-') || '|' || amount_eur_cents FROM commerce.refund_approval_request WHERE id = '${id}'), 'none')`,
    );
  const legRows = (id: string): string =>
    q(
      `SELECT coalesce(string_agg(kind || '|' || status || '|' || amount_eur_cents, ',' ORDER BY id), 'none') FROM commerce.settlement_obligation WHERE refund_approval_request_id = '${id}'`,
    );
  const driveTimers = (id: string): number =>
    Number(
      q(
        `SELECT count(*) FROM apps.due_timer t JOIN commerce.settlement_obligation s ON s.id = t.target_id WHERE s.refund_approval_request_id = '${id}' AND t.fired_at IS NULL`,
      ),
    );
  const ticketCount = (requestId: string): number =>
    Number(
      q(`SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = 'refund-approval:${requestId}'`),
    );
  const unconsumedStepUps = (adminId: string, action: string): number =>
    Number(
      q(
        `SELECT count(*) FROM ops.admin_webauthn_challenge WHERE admin_user_id = '${adminId}' AND action_type = '${action}' AND consumed_at IS NULL`,
      ),
    );

  beforeAll(async () => {
    clock = fileClock();
    appDb = await connectAs('app_core', itConnection('app_core'));
    digester = new FieldDigester(
      readFileSync(join(process.env['SECRETS_DIR'] ?? '', 'compliance_digest_key'), 'utf8').trim(),
    );
    h = await openRouteHarness();
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
  });
  afterAll(async () => {
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    // the refund tables are append-only (a test never loosens them: fitness t6-refund-gate): retire what a LATER file would pick up (timers, open tickets, the orphan-intent sweep)
    retireStateSince(clock);
    q(`DELETE FROM commerce.promo_code WHERE code LIKE 'IT3P-%'`);
    await h?.close();
    await appDb?.destroy();
  });

  describe('POST /orders/:orderId/refund (MANUAL_REFUND_REQUEST, selfApproval)', () => {
    it('SUPER_ADMIN: EUR 50 is its own approval in ONE transaction: 201 APPROVED, the leg released with its drive timer, approved by the caller, audit joined to the request by the challenge', async () => {
      const order = fx.order();
      const p = refundPayload(order);
      const res = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/orders/${order}/refund`,
        'MANUAL_REFUND_REQUEST',
        p,
      );
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body).toEqual({ request_id: p['request_id'], status: 'APPROVED', created: true });
      expect(requestRow(String(p['request_id']))).toBe('APPROVED|SUPER_ADMIN|5000');
      expect(legRows(String(p['request_id']))).toBe('PARTIAL_REFUND|PENDING|5000');
      expect(driveTimers(String(p['request_id']))).toBe(1);
      expect(
        ticketCount(String(p['request_id'])),
        'a self-approved request never waits, so it raises no ticket',
      ).toBe(0);
      expect(
        q(
          `SELECT (a.step_up_challenge_sha256 = r.step_up_challenge_sha256) FROM ops.admin_audit_log a, commerce.refund_approval_request r WHERE a.action = 'MANUAL_REFUND_REQUEST' AND a.target_id = '${String(p['request_id'])}' AND r.id::text = a.target_id`,
        ),
      ).toBe('t');
    });

    it('the audit row is zero-PII: the closed reason code, the status, the amount and counts; no order id, e-mail or address', async () => {
      const applicant = fx.applicant();
      const order = fx.order({ applicantId: applicant });
      q(`UPDATE commerce."order" SET payer_email = 'canary.payer@example.test' WHERE id = '${order}'`);
      const p = refundPayload(order, { reason_code: 'GOODWILL_DELAY' });
      expect(
        (await h.signed('SUPER_ADMIN', 'POST', `${base}/orders/${order}/refund`, 'MANUAL_REFUND_REQUEST', p))
          .status,
      ).toBe(201);
      const audit = auditText('MANUAL_REFUND_REQUEST', String(p['request_id']));
      expect(audit).toContain('"reason_code": "GOODWILL_DELAY"');
      expect(audit).toContain('"request_status": "APPROVED"');
      expect(audit).toContain('"self_approved": true');
      for (const pii of ['canary.payer', 'example.test', applicant, order])
        expect(audit, pii).not.toContain(pii);
    });

    it('OPS_MANAGER within its cap approves itself; over its cap the request QUEUES (PENDING_APPROVAL, leg AWAITING_APPROVAL, no timer, one P1 ticket) and a SUPER_ADMIN then approves it with REFUND_APPROVE', async () => {
      const o = h.admin('OPS_MANAGER');
      q(`UPDATE ops.admin_user SET refund_cap_eur_cents = 10000 WHERE id = '${o.id}'`);
      const order = fx.order({ grossCents: 60_000 });
      const within = refundPayload(order, { amount_eur_cents: 10_000 });
      const okRes = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/orders/${order}/refund`,
        'MANUAL_REFUND_REQUEST',
        within,
      );
      expect(okRes.status, JSON.stringify(okRes.body)).toBe(201);
      expect(okRes.body['status']).toBe('APPROVED');
      expect(requestRow(String(within['request_id']))).toBe('APPROVED|OPS_MANAGER|10000');

      const over = refundPayload(order, { amount_eur_cents: 15_000 });
      const queued = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/orders/${order}/refund`,
        'MANUAL_REFUND_REQUEST',
        over,
      );
      expect(queued.status, JSON.stringify(queued.body)).toBe(201);
      expect(queued.body).toEqual({
        request_id: over['request_id'],
        status: 'PENDING_APPROVAL',
        queued_reason: 'CAP_EXCEEDED',
        created: true,
      });
      expect(requestRow(String(over['request_id']))).toBe('PENDING_APPROVAL|-|15000');
      expect(legRows(String(over['request_id']))).toBe('PARTIAL_REFUND|AWAITING_APPROVAL|15000');
      expect(driveTimers(String(over['request_id']))).toBe(0);
      expect(ticketCount(String(over['request_id']))).toBe(1);

      // control: the queue is real, a supervisor approves it through the existing approval route
      const group = `ops:${String(over['request_id'])}`;
      const approve = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/refund-requests/${String(over['request_id'])}/approve`,
        'REFUND_APPROVE',
        { request_id: over['request_id'], group_key: group, amount_eur_cents: 15_000 },
      );
      expect(approve.status, JSON.stringify(approve.body)).toBe(200);
      expect(requestRow(String(over['request_id']))).toBe('APPROVED|SUPER_ADMIN|15000');
    });

    it('[T7 U-7] the role ceilings bind whatever the personal cap: OPS_MANAGER (cap EUR 10,000) approves itself at EUR 150 and QUEUES one cent over; SUPER_ADMIN at EUR 500 and one cent over; EUR 1,000 is the most one request may name', async () => {
      const o = h.admin('OPS_MANAGER');
      q(`UPDATE ops.admin_user SET refund_cap_eur_cents = 1000000 WHERE id = '${o.id}'`);
      const post = (role: 'OPS_MANAGER' | 'SUPER_ADMIN', order: string, cents: number) => {
        const p = refundPayload(order, { amount_eur_cents: cents });
        return h
          .signed(role, 'POST', `${base}/orders/${order}/refund`, 'MANUAL_REFUND_REQUEST', p)
          .then((res) => ({ res, id: String(p['request_id']) }));
      };
      const big = fx.order({ grossCents: 400_000 });
      const a = await post('OPS_MANAGER', big, 15_000);
      expect(a.res.body['status'], JSON.stringify(a.res.body)).toBe('APPROVED');
      const b = await post('OPS_MANAGER', big, 15_001);
      expect(b.res.body).toMatchObject({ status: 'PENDING_APPROVAL', queued_reason: 'CAP_EXCEEDED' });
      expect(requestRow(b.id)).toBe('PENDING_APPROVAL|-|15001');
      const c = await post('SUPER_ADMIN', big, 50_000);
      expect(c.res.body['status'], JSON.stringify(c.res.body)).toBe('APPROVED');
      const d = await post('SUPER_ADMIN', fx.order({ grossCents: 400_000 }), 50_001);
      expect(d.res.body).toMatchObject({ status: 'PENDING_APPROVAL', queued_reason: 'CAP_EXCEEDED' });
      expect(legRows(d.id)).toBe('PARTIAL_REFUND|AWAITING_APPROVAL|50001');
      expect(ticketCount(d.id)).toBe(1);
      // the founder cannot approve a request it created itself (approver <> creator): REFUND_APPROVER_IS_CREATOR
      const own = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/refund-requests/${d.id}/approve`,
        'REFUND_APPROVE',
        { request_id: d.id, group_key: `ops:${d.id}`, amount_eur_cents: 50_001 },
      );
      expect(own.status, JSON.stringify(own.body)).toBe(403);
      expect(requestRow(d.id)).toBe('PENDING_APPROVAL|-|50001');
      // CONTROL: another admin whose personal cap covers it approves the very same request
      const second = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/refund-requests/${d.id}/approve`,
        'REFUND_APPROVE',
        { request_id: d.id, group_key: `ops:${d.id}`, amount_eur_cents: 50_001 },
      );
      expect(second.status, JSON.stringify(second.body)).toBe(200);
      expect(requestRow(d.id)).toBe('APPROVED|OPS_MANAGER|50001');
    });

    it('[T7 U-7] the cumulative staff refunds of an order stop at min(card-paid, EUR 1,000): the request that would pass it is 409 ORDER_MANUAL_CAP_EXCEEDED and leaves nothing; the same amount on a fresh order is the control', async () => {
      const order = fx.order({ grossCents: 250_000 });
      const first = refundPayload(order, { amount_eur_cents: 60_000 });
      expect(
        (
          await h.signed(
            'SUPER_ADMIN',
            'POST',
            `${base}/orders/${order}/refund`,
            'MANUAL_REFUND_REQUEST',
            first,
          )
        ).status,
      ).toBe(201);
      const over = refundPayload(order, { amount_eur_cents: 40_001 });
      const refused = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/orders/${order}/refund`,
        'MANUAL_REFUND_REQUEST',
        over,
      );
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body).toMatchObject({ detail: 'ORDER_MANUAL_CAP_EXCEEDED' });
      expect(requestRow(String(over['request_id']))).toBe('none');
      const exact = refundPayload(order, { amount_eur_cents: 40_000 });
      expect(
        (
          await h.signed(
            'SUPER_ADMIN',
            'POST',
            `${base}/orders/${order}/refund`,
            'MANUAL_REFUND_REQUEST',
            exact,
          )
        ).status,
      ).toBe(201);
      const fresh = fx.order({ grossCents: 250_000 });
      const control = refundPayload(fresh, { amount_eur_cents: 40_001 });
      expect(
        (
          await h.signed(
            'SUPER_ADMIN',
            'POST',
            `${base}/orders/${fresh}/refund`,
            'MANUAL_REFUND_REQUEST',
            control,
          )
        ).status,
      ).toBe(201);
    });

    it('[T7 U-7][R1 HIGH] the self-approval ceiling is a TOTAL per order and creator: OPS_MANAGER 6 x EUR 150 + EUR 100 on a EUR 1,000 order approves the FIRST and queues the rest; SUPER_ADMIN 2 x EUR 500 approves one; a fresh order and another admin are the controls', async () => {
      const o = h.admin('OPS_MANAGER');
      q(`UPDATE ops.admin_user SET refund_cap_eur_cents = 1000000 WHERE id = '${o.id}'`);
      const post = async (role: 'OPS_MANAGER' | 'SUPER_ADMIN', order: string, cents: number) => {
        const p = refundPayload(order, { amount_eur_cents: cents });
        const res = await h.signed(
          role,
          'POST',
          `${base}/orders/${order}/refund`,
          'MANUAL_REFUND_REQUEST',
          p,
        );
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return { body: res.body, id: String(p['request_id']) };
      };
      const order = fx.order({ grossCents: 100_000 });
      const split = [15_000, 15_000, 15_000, 15_000, 15_000, 15_000, 10_000];
      const outcomes: string[] = [];
      for (const cents of split)
        outcomes.push(String((await post('OPS_MANAGER', order, cents)).body['status']));
      // the old per-request reading would have released all seven (EUR 1,000 with no second approver)
      expect(outcomes).toEqual(['APPROVED', ...Array<string>(6).fill('PENDING_APPROVAL')]);
      expect(
        q(
          `SELECT coalesce(sum(amount_eur_cents), 0) FROM commerce.refund_approval_request WHERE order_id = '${order}' AND status = 'APPROVED'`,
        ),
      ).toBe('15000');
      const queuedRows = q(
        `SELECT count(*) FROM commerce.refund_approval_request WHERE order_id = '${order}' AND status = 'PENDING_APPROVAL'`,
      );
      expect(queuedRows).toBe('6');
      // CONTROL: the same admin on a fresh order is within the cap again
      const shared = fx.order({ grossCents: 100_000 });
      expect((await post('OPS_MANAGER', shared, 15_000)).body['status']).toBe('APPROVED');
      // CONTROL: another admin has its own ceiling on the order the first one has used up
      expect((await post('SUPER_ADMIN', shared, 40_000)).body['status']).toBe('APPROVED');
      // SUPER_ADMIN: 2 x EUR 500 on one order queues the second (the first self-approved total is the whole ceiling)
      const big = fx.order({ grossCents: 100_000 });
      const first = await post('SUPER_ADMIN', big, 50_000);
      const second = await post('SUPER_ADMIN', big, 50_000);
      expect(first.body['status']).toBe('APPROVED');
      expect(second.body).toMatchObject({ status: 'PENDING_APPROVAL', queued_reason: 'CAP_EXCEEDED' });
      expect(legRows(second.id)).toBe('PARTIAL_REFUND|AWAITING_APPROVAL|50000');
      expect(driveTimers(second.id)).toBe(0);
      expect(ticketCount(second.id)).toBe(1);
    });

    it('[T7 U-7][R1 HIGH] two concurrent self-approvals of one order cannot both pass the total: exactly one of 2 x EUR 100 (ceiling EUR 150) is APPROVED', async () => {
      // the total is per creator, so it is one admin twice: a passkey that always reports 0, because two rising counters are refused when the later one is consumed first
      const o = await h.another('OPS_MANAGER', new SoftAuthenticator({ counterMode: 'fixed', signCount: 0 }));
      q(`UPDATE ops.admin_user SET refund_cap_eur_cents = 1000000 WHERE id = '${o.admin.id}'`);
      const order = fx.order({ grossCents: 100_000 });
      const fire = (): Promise<string> => {
        const p = refundPayload(order, { amount_eur_cents: 10_000 });
        return h
          .signed(o, 'POST', `${base}/orders/${order}/refund`, 'MANUAL_REFUND_REQUEST', p)
          .then((res) => String(res.body['status']));
      };
      const results = await Promise.all([fire(), fire()]);
      expect(results.slice().sort()).toEqual(['APPROVED', 'PENDING_APPROVAL']);
    });

    it('STUDENT_SUPPORT is request-only: its request QUEUES (ROLE_REQUEST_ONLY) even for EUR 1; FINANCE_ANALYST and WIKI_EDITOR are 403 before the body is read', async () => {
      const order = fx.order();
      const p = refundPayload(order, { amount_eur_cents: 100 });
      const res = await h.signed(
        'STUDENT_SUPPORT',
        'POST',
        `${base}/orders/${order}/refund`,
        'MANUAL_REFUND_REQUEST',
        p,
      );
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body).toMatchObject({ status: 'PENDING_APPROVAL', queued_reason: 'ROLE_REQUEST_ONLY' });
      expect(ticketCount(String(p['request_id']))).toBe(1);
      for (const role of ['FINANCE_ANALYST', 'WIKI_EDITOR'] as const) {
        const denied = await h.signed(
          role,
          'POST',
          `${base}/orders/${order}/refund`,
          'MANUAL_REFUND_REQUEST',
          refundPayload(order),
        );
        expect(denied.status, role).toBe(403);
      }
    });

    it('TAMPERED PAYLOAD: signed for EUR 50, sent as EUR 900 (or another reason) is 403 and leaves no request, no leg and an UNCONSUMED challenge; the untampered call is the control', async () => {
      const order = fx.order();
      const signed = refundPayload(order);
      const path = `${base}/orders/${order}/refund`;
      const before = unconsumedStepUps(h.admin('SUPER_ADMIN').id, 'MANUAL_REFUND_REQUEST');
      const attempts: Record<string, unknown>[] = [
        { ...signed, amount_eur_cents: 90_000 },
        { ...signed, reason_code: 'GOODWILL_DELAY' },
        { ...signed, request_id: randomUUID() },
      ];
      for (const tampered of attempts) {
        const res = await h.signed('SUPER_ADMIN', 'POST', path, 'MANUAL_REFUND_REQUEST', signed, tampered);
        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(requestRow(String(tampered['request_id']))).toBe('none');
        expect(legRows(String(tampered['request_id']))).toBe('none');
      }
      expect(unconsumedStepUps(h.admin('SUPER_ADMIN').id, 'MANUAL_REFUND_REQUEST')).toBe(before + 3);
      expect((await h.signed('SUPER_ADMIN', 'POST', path, 'MANUAL_REFUND_REQUEST', signed)).status).toBe(201);
      // the signature names ONE order: the payload of another order on this path is refused before anything is consumed
      const other = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/orders/${fx.order()}/refund`,
        'MANUAL_REFUND_REQUEST',
        refundPayload(order),
      );
      expect(other.status).toBe(400);
    });

    it('a retry of the same request id is the SAME request (200, created false, one leg, audited as a replay); the same id for another amount is a 409', async () => {
      const order = fx.order();
      const p = refundPayload(order);
      const path = `${base}/orders/${order}/refund`;
      expect((await h.signed('SUPER_ADMIN', 'POST', path, 'MANUAL_REFUND_REQUEST', p)).status).toBe(201);
      const retry = await h.signed('SUPER_ADMIN', 'POST', path, 'MANUAL_REFUND_REQUEST', p);
      expect(retry.status, JSON.stringify(retry.body)).toBe(200);
      expect(retry.body).toEqual({ request_id: p['request_id'], status: 'APPROVED', created: false });
      expect(legRows(String(p['request_id']))).toBe('PARTIAL_REFUND|PENDING|5000');
      expect(auditCountOf('MANUAL_REFUND_REQUEST_REPLAY', String(p['request_id']))).toBe(1);
      const clash = await h.signed('SUPER_ADMIN', 'POST', path, 'MANUAL_REFUND_REQUEST', {
        ...p,
        amount_eur_cents: 6_000,
      });
      expect(clash.status).toBe(409);
      expect(clash.body['code']).toBe('DUPLICATE_REQUEST');
    });

    it('refuses what cannot be refunded: an unknown order 404; an order that is not PAID, has no PaymentIntent, or has less left than asked 409', async () => {
      const unknown = randomUUID();
      expect(
        (
          await h.signed(
            'SUPER_ADMIN',
            'POST',
            `${base}/orders/${unknown}/refund`,
            'MANUAL_REFUND_REQUEST',
            refundPayload(unknown),
          )
        ).status,
      ).toBe(404);
      const cases: Array<[string, string, Record<string, unknown>]> = [
        ['ORDER_NOT_PAID', fx.order({ status: 'PENDING_PAYMENT' }), {}],
        ['NO_PAYMENT_INTENT', fx.order({ pi: null }), {}],
        ['AMOUNT_EXCEEDS_REFUNDABLE', fx.order({ grossCents: 4_000 }), { amount_eur_cents: 4_001 }],
      ];
      for (const [reason, order, over] of cases) {
        const p = refundPayload(order, over);
        const res = await h.signed(
          'SUPER_ADMIN',
          'POST',
          `${base}/orders/${order}/refund`,
          'MANUAL_REFUND_REQUEST',
          p,
        );
        expect(res.status, reason).toBe(409);
        expect(JSON.stringify(res.body), reason).toContain(reason);
        expect(requestRow(String(p['request_id'])), reason).toBe('none');
      }
      // the committed total counts: a first refund of EUR 30 of EUR 40 leaves EUR 10
      const order = fx.order({ grossCents: 4_000 });
      expect(
        (
          await h.signed(
            'SUPER_ADMIN',
            'POST',
            `${base}/orders/${order}/refund`,
            'MANUAL_REFUND_REQUEST',
            refundPayload(order, { amount_eur_cents: 3_000 }),
          )
        ).status,
      ).toBe(201);
      expect(
        (
          await h.signed(
            'SUPER_ADMIN',
            'POST',
            `${base}/orders/${order}/refund`,
            'MANUAL_REFUND_REQUEST',
            refundPayload(order, { amount_eur_cents: 1_001 }),
          )
        ).status,
      ).toBe(409);
      expect(
        (
          await h.signed(
            'SUPER_ADMIN',
            'POST',
            `${base}/orders/${order}/refund`,
            'MANUAL_REFUND_REQUEST',
            refundPayload(order, { amount_eur_cents: 1_000 }),
          )
        ).status,
      ).toBe(201);
    });
  });

  describe('POST /promos (PROMO_MINT, discount pinned: U-6 interim)', () => {
    const promo = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
      code: `IT3P-${randomUUID().slice(0, 8).toUpperCase()}`,
      kind: 'IELTS_PARTNER',
      beneficiary_ref: `partner-${randomUUID().slice(0, 8)}`,
      partner_bounty_cents: 1_500,
      reason: 'new partner agreed by the founder',
      ...over,
    });
    const row = (code: string): string =>
      q(
        `SELECT coalesce((SELECT kind || '|' || discount_eur_cents || '|' || coalesce(partner_bounty_cents::text, '-') || '|' || active FROM commerce.promo_code WHERE code = '${code}'), 'none')`,
      );

    it('OPS_MANAGER and SUPER_ADMIN mint a code: 201, the discount is the pinned EUR 20, the bounty as asked, active; the audit row names the code and the kind, never the beneficiary', async () => {
      for (const role of ['OPS_MANAGER', 'SUPER_ADMIN'] as const) {
        const p = promo();
        const res = await h.signed(role, 'POST', `${base}/promos`, 'PROMO_MINT', p);
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(res.body).toEqual({ code: p['code'], kind: 'IELTS_PARTNER' });
        expect(row(String(p['code']))).toBe('IELTS_PARTNER|2000|1500|true');
        const audit = auditText('PROMO_MINT', `PROMO:${String(p['code'])}`);
        expect(audit).toContain('"promo_kind": "IELTS_PARTNER"');
        expect(audit).toContain('"bounty_cents": 1500');
        expect(audit).not.toContain(String(p['beneficiary_ref']));
      }
    });

    it('STUDENT_SUPPORT, WIKI_EDITOR and FINANCE_ANALYST are 403 (RBAC row)', async () => {
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect((await h.signed(role, 'POST', `${base}/promos`, 'PROMO_MINT', promo())).status, role).toBe(
          403,
        );
    });

    it('TAMPERED PAYLOAD: signed with bounty EUR 15, sent with EUR 35 is 403 and mints nothing; the discount is not a field (an extra key is refused before a challenge exists) and the column CHECK holds it at 2000', async () => {
      const p = promo();
      const tampered = { ...p, partner_bounty_cents: 3_500 };
      const res = await h.signed('OPS_MANAGER', 'POST', `${base}/promos`, 'PROMO_MINT', p, tampered);
      expect(res.status).toBe(403);
      expect(row(String(p['code']))).toBe('none');
      expect((await h.signed('OPS_MANAGER', 'POST', `${base}/promos`, 'PROMO_MINT', p)).status).toBe(201);
      const withDiscount = await h.signed('OPS_MANAGER', 'POST', `${base}/promos`, 'PROMO_MINT', {
        ...promo(),
        discount_eur_cents: 1_000,
      });
      expect(withDiscount.stage).toBe('options');
      expect(withDiscount.status).toBeGreaterThanOrEqual(400);
      expect(() =>
        asMigrator(
          `INSERT INTO commerce.promo_code (code, kind, beneficiary_ref, discount_eur_cents) VALUES ('IT3P-CHECK', 'AMBASSADOR', 'x-partner', 1000)`,
        ),
      ).toThrow(/discount_eur_cents/);
    });

    it('[F1][R-STEPUP-1] FAILING CONTROL: a direct INSERT of a partner / ambassador code as the ops-api login is 42501 (the table guard), and a code is never rewritten or deleted by that login; the route (the definer) still mints', async () => {
      const direct = (code: string, kind: string) =>
        sql`INSERT INTO commerce.promo_code (code, kind, beneficiary_ref) VALUES (${code}, ${kind}, 'x-partner')`.execute(
          h.it$.db,
        );
      for (const kind of ['IELTS_PARTNER', 'AMBASSADOR']) {
        const code = `IT3D-${randomUUID().slice(0, 8).toUpperCase()}`;
        const err = await direct(code, kind).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(pgErrorCode(err), kind).toBe('42501');
        expect(row(code)).toBe('none');
      }
      const minted = promo();
      expect((await h.signed('OPS_MANAGER', 'POST', `${base}/promos`, 'PROMO_MINT', minted)).status).toBe(
        201,
      );
      const code = String(minted['code']);
      for (const statement of [
        sql`UPDATE commerce.promo_code SET active = false WHERE code = ${code}`,
        sql`DELETE FROM commerce.promo_code WHERE code = ${code}`,
      ]) {
        const err = await statement.execute(h.it$.db).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(pgErrorCode(err)).toBe('42501');
      }
      expect(row(code)).toBe('IELTS_PARTNER|2000|1500|true');
      for (const priv of ['UPDATE', 'DELETE'])
        expect(
          q(`SELECT has_table_privilege('ops_api_server', 'commerce.promo_code', '${priv}')`),
          `${priv}: T8 0034 (was 't', inherited from app_core, the guard trigger the only fence): the grant is gone, the trigger is the second fence`,
        ).toBe('f');
      expect(q(`SELECT has_table_privilege('ops_api_server', 'commerce.promo_code', 'INSERT')`)).toBe('f');
    });

    it('[reviewer P2 M-3] LIVE PROOF of the promo guards: with INSERT / UPDATE / DELETE granted to ops_api for this test, the triggers alone still refuse the login (PROMO_MINT_NEEDS_STEP_UP, PROMO_CODE_IMMUTABLE_FOR_OPS_API), and with each trigger disabled the statement goes through', async () => {
      const code = `IT3G-${randomUUID().slice(0, 8).toUpperCase()}`;
      const run = (statement: ReturnType<typeof sql>) =>
        statement.execute(h.it$.db).then(
          () => undefined,
          (e: unknown) => e,
        );
      q('GRANT INSERT, UPDATE, DELETE ON commerce.promo_code TO ops_api');
      try {
        const insert = sql`INSERT INTO commerce.promo_code (code, kind, beneficiary_ref) VALUES (${code}, 'AMBASSADOR', 'x-partner')`;
        const refusedInsert = await run(insert);
        expect(pgErrorCode(refusedInsert)).toBe('42501');
        expect((refusedInsert as Error).message).toContain('PROMO_MINT_NEEDS_STEP_UP');
        q('ALTER TABLE commerce.promo_code DISABLE TRIGGER trg_promo_code_insert_guard');
        try {
          expect(await run(insert)).toBeUndefined(); // the control: without the trigger the grant alone lets the login mint
          expect(row(code)).not.toBe('none');
        } finally {
          q('ALTER TABLE commerce.promo_code ENABLE TRIGGER trg_promo_code_insert_guard');
        }
        const refusedUpdate = await run(
          sql`UPDATE commerce.promo_code SET active = false WHERE code = ${code}`,
        );
        expect(pgErrorCode(refusedUpdate)).toBe('42501');
        expect((refusedUpdate as Error).message).toContain('PROMO_CODE_IMMUTABLE_FOR_OPS_API');
        const refusedDelete = await run(sql`DELETE FROM commerce.promo_code WHERE code = ${code}`);
        expect((refusedDelete as Error).message).toContain('PROMO_CODE_IMMUTABLE_FOR_OPS_API');
        q('ALTER TABLE commerce.promo_code DISABLE TRIGGER trg_promo_code_rewrite_guard');
        try {
          expect(await run(sql`DELETE FROM commerce.promo_code WHERE code = ${code}`)).toBeUndefined();
          expect(row(code)).toBe('none');
        } finally {
          q('ALTER TABLE commerce.promo_code ENABLE TRIGGER trg_promo_code_rewrite_guard');
        }
      } finally {
        q('REVOKE INSERT, UPDATE, DELETE ON commerce.promo_code FROM ops_api');
        q(`DELETE FROM commerce.promo_code WHERE code = '${code}'`);
      }
      expect(q(`SELECT has_table_privilege('ops_api_server', 'commerce.promo_code', 'INSERT')`)).toBe('f');
    });

    it('a code that exists is never overwritten (409), a peer-referral prefix, a lower-case code, a bounty over EUR 35 and a name as beneficiary are refused before a challenge exists', async () => {
      const first = promo();
      expect((await h.signed('SUPER_ADMIN', 'POST', `${base}/promos`, 'PROMO_MINT', first)).status).toBe(201);
      const again = await h.signed('SUPER_ADMIN', 'POST', `${base}/promos`, 'PROMO_MINT', {
        ...first,
        kind: 'AMBASSADOR',
        partner_bounty_cents: 2_000,
      });
      expect(again.status).toBe(409);
      expect(row(String(first['code']))).toBe('IELTS_PARTNER|2000|1500|true');
      for (const bad of [
        { code: 'PRM-ABCD2345' },
        { code: 'it3p-lower' },
        { partner_bounty_cents: 3_501 },
        { beneficiary_ref: 'Jane Doe' },
        { kind: 'PEER_REFERRAL' },
      ]) {
        const res = await h.signed('SUPER_ADMIN', 'POST', `${base}/promos`, 'PROMO_MINT', promo(bad));
        expect(res.stage, JSON.stringify(bad)).toBe('options');
        expect(res.status).toBeGreaterThanOrEqual(400);
      }
    });
  });

  describe('POST /orders/:orderId/pii-redact (ORDER_PII_REDACT)', () => {
    // a VALID record of the WORM chain (keyed digests of every column, written by the product's own appender): a hand-made row with empty digests stays in the append-only chain
    // for the rest of the run and fails every later `verifyComplianceChains` of another file
    const evidence = async (orderId: string, ip: string): Promise<string> => {
      const id = randomUUID();
      await appendVatEvidenceIn(appDb, digester, {
        id,
        orderId,
        attemptId: randomUUID(),
        ipCountry: null,
        cardBinCountry: null,
        declaredResidency: 'KZ',
        vpnDetected: false,
        asn: null,
        fxRateSource: 'ECB',
        fxRate: '1.8800',
        outcome: 'ACCEPTED',
        clientIp: ip,
        createdAt: new Date(),
      });
      return id;
    };

    it("redacts the order's personal evidence through the definer: the address is gone, the row stays, the count is returned, the audit row holds the count and no address", async () => {
      const order = fx.order();
      const id = await evidence(order, '198.51.100.77');
      const reason = 'student asked for erasure of the checkout evidence';
      const res = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/orders/${order}/pii-redact`,
        'ORDER_PII_REDACT',
        { order_id: order, reason },
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ order_id: order, redacted: 1 });
      expect(
        q(
          `SELECT coalesce(client_ip, 'NULL') || '|' || (redacted_at IS NOT NULL) FROM compliance.non_eu_vat_evidence WHERE id = '${id}'`,
        ),
      ).toBe('NULL|true');
      const audit = auditText('ORDER_PII_REDACT', order);
      expect(audit).toContain('"redacted_count": 1');
      expect(audit).not.toContain('198.51.100.77');
      // idempotent: a second redaction finds nothing left
      const again = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/orders/${order}/pii-redact`,
        'ORDER_PII_REDACT',
        { order_id: order, reason },
      );
      expect(again.body).toEqual({ order_id: order, redacted: 0 });
    });

    it('TAMPERED PAYLOAD: signed for one reason, sent with another is 403 and redacts nothing; an unknown order is 404; STUDENT_SUPPORT, WIKI_EDITOR and FINANCE_ANALYST are 403', async () => {
      const order = fx.order();
      const id = await evidence(order, '198.51.100.78');
      const signed = { order_id: order, reason: 'student asked for erasure of the checkout evidence' };
      const res = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/orders/${order}/pii-redact`,
        'ORDER_PII_REDACT',
        signed,
        {
          ...signed,
          reason: 'another reason that nobody signed',
        },
      );
      expect(res.status).toBe(403);
      expect(q(`SELECT client_ip FROM compliance.non_eu_vat_evidence WHERE id = '${id}'`)).toBe(
        '198.51.100.78',
      );
      const ghost = randomUUID();
      expect(
        (
          await h.signed('SUPER_ADMIN', 'POST', `${base}/orders/${ghost}/pii-redact`, 'ORDER_PII_REDACT', {
            order_id: ghost,
            reason: signed.reason,
          })
        ).status,
      ).toBe(404);
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect(
          (await h.signed(role, 'POST', `${base}/orders/${order}/pii-redact`, 'ORDER_PII_REDACT', signed))
            .status,
          role,
        ).toBe(403);
    });
  });

  describe('POST /settlement-obligations/:obligationId/mail-resend (OPS_MAIL_RESEND)', () => {
    it('enqueues ONE SEND_RECEIPT obligation with its drive timer; the second call is the same row (replay, audited as such); the audit row carries a template code, no address', async () => {
      const { obligationId } = fx.manualPayout();
      const p = { source_obligation_id: obligationId, template: 'manual' };
      const path = `${base}/settlement-obligations/${obligationId}/mail-resend`;
      const res = await h.signed('SUPER_ADMIN', 'POST', path, 'OPS_MAIL_RESEND', p);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body['enqueued']).toBe(true);
      const mailId = String(res.body['obligation_id']);
      expect(
        q(
          `SELECT kind || '|' || status || '|' || reason_code FROM commerce.settlement_obligation WHERE id = '${mailId}'`,
        ),
      ).toBe('SEND_RECEIPT|PENDING|MANUAL_PAYOUT');
      expect(
        Number(q(`SELECT count(*) FROM apps.due_timer WHERE target_id = '${mailId}' AND fired_at IS NULL`)),
      ).toBe(1);
      const again = await h.signed('OPS_MANAGER', 'POST', path, 'OPS_MAIL_RESEND', p);
      expect(again.body).toEqual({ obligation_id: mailId, enqueued: false });
      expect(auditCountOf('OPS_MAIL_RESEND', obligationId)).toBe(1);
      expect(auditCountOf('OPS_MAIL_RESEND_REPLAY', obligationId)).toBe(1);
      expect(auditText('OPS_MAIL_RESEND', obligationId)).toContain('"template_code": "TEMPLATE_MANUAL"');
      q(`DELETE FROM apps.due_timer WHERE target_id = '${mailId}'`);
      q(`DELETE FROM commerce.settlement_obligation WHERE id = '${mailId}'`);
    });

    it('[reviewer P2 M-5] the failed-refund template succeeds as the real login too: ONE SEND_RECEIPT / FAILED_REFUND obligation with its drive timer, the same row on replay, and the manual template stays a different row', async () => {
      const { obligationId } = fx.refundedFailedOrder();
      const p = { source_obligation_id: obligationId, template: 'failed-refund' };
      const path = `${base}/settlement-obligations/${obligationId}/mail-resend`;
      const res = await h.signed('SUPER_ADMIN', 'POST', path, 'OPS_MAIL_RESEND', p);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body['enqueued']).toBe(true);
      const mailId = String(res.body['obligation_id']);
      expect(
        q(
          `SELECT kind || '|' || status || '|' || reason_code || '|' || dedupe_key FROM commerce.settlement_obligation WHERE id = '${mailId}'`,
        ),
      ).toBe(`SEND_RECEIPT|PENDING|FAILED_REFUND|mail:failed-refund:${obligationId}`);
      expect(
        Number(q(`SELECT count(*) FROM apps.due_timer WHERE target_id = '${mailId}' AND fired_at IS NULL`)),
      ).toBe(1);
      const again = await h.signed('OPS_MANAGER', 'POST', path, 'OPS_MAIL_RESEND', p);
      expect(again.body).toEqual({ obligation_id: mailId, enqueued: false });
      expect(auditText('OPS_MAIL_RESEND', obligationId)).toContain(
        '"template_code": "TEMPLATE_FAILED_REFUND"',
      );
      q(`DELETE FROM apps.due_timer WHERE target_id = '${mailId}'`);
      q(`DELETE FROM commerce.settlement_obligation WHERE id = '${mailId}'`);
    });

    it('[R5 C2-H1] a signed mail that would not be true of its source is 409 MAIL_SOURCE_NOT_ELIGIBLE: no mail, no audit row, and the step-up is not spent', async () => {
      const manual = fx.manualPayout().obligationId;
      const repaid = fx.refundedFailedOrder().obligationId;
      const payment = randomUUID();
      q(
        `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, reason_code, status)
           VALUES ('${payment}', 'it:${payment}', 'ORDER_PAID', '${fx.order({ status: 'FAILED', pi: 'pi_it_untrue' })}', 'pi_it_untrue', 'IT', 'SUCCEEDED')`,
      );
      for (const [source, template] of [
        [manual, 'failed-refund'],
        [repaid, 'manual'],
        [payment, 'failed-refund'],
        [payment, 'manual'],
      ] as const) {
        const who = h.admin('SUPER_ADMIN').id;
        const unspent = unconsumedStepUps(who, 'OPS_MAIL_RESEND');
        const res = await h.signed(
          'SUPER_ADMIN',
          'POST',
          `${base}/settlement-obligations/${source}/mail-resend`,
          'OPS_MAIL_RESEND',
          { source_obligation_id: source, template },
        );
        expect([res.status, res.body['code']], template).toEqual([409, 'STATE_CONFLICT']);
        expect(JSON.stringify(res.body)).toContain('MAIL_SOURCE_NOT_ELIGIBLE');
        expect(
          q(
            `SELECT count(*) FROM commerce.settlement_obligation WHERE dedupe_key = 'mail:${template}:${source}'`,
          ),
        ).toBe('0');
        expect(auditCountOf('OPS_MAIL_RESEND', source)).toBe(0);
        expect(unconsumedStepUps(who, 'OPS_MAIL_RESEND')).toBe(unspent + 1);
      }
      q(`DELETE FROM commerce.settlement_obligation WHERE id = '${payment}'`);
    });

    it('TAMPERED PAYLOAD: signed for the manual template, sent as failed-refund is 403 and enqueues nothing; a ghost source is 404; the allowed set is S and O only', async () => {
      const { obligationId } = fx.manualPayout();
      const path = `${base}/settlement-obligations/${obligationId}/mail-resend`;
      const signed = { source_obligation_id: obligationId, template: 'manual' };
      const res = await h.signed('SUPER_ADMIN', 'POST', path, 'OPS_MAIL_RESEND', signed, {
        ...signed,
        template: 'failed-refund',
      });
      expect(res.status).toBe(403);
      expect(
        Number(
          q(
            `SELECT count(*) FROM commerce.settlement_obligation WHERE dedupe_key = 'mail:failed-refund:${obligationId}'`,
          ),
        ),
      ).toBe(0);
      const ghost = randomUUID();
      expect(
        (
          await h.signed(
            'SUPER_ADMIN',
            'POST',
            `${base}/settlement-obligations/${ghost}/mail-resend`,
            'OPS_MAIL_RESEND',
            { source_obligation_id: ghost, template: 'manual' },
          )
        ).status,
      ).toBe(404);
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect((await h.signed(role, 'POST', path, 'OPS_MAIL_RESEND', signed)).status, role).toBe(403);
    });
  });
});
