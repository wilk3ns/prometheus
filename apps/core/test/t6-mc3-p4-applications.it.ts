import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { auditCountOf, auditText, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { parseLegs } from '../src/modules/commerce/domain/swap-legs.js';
import { M3Fixtures } from './support/m3-fixtures.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';

/**
 * [T6-M-C3][P4 item 1][ENG-T6 section 6 M3, docs/08 Module 3 "Application Controls"; ENG-T5 section 0 rule 4 (the T7 Ops unlock), docs/08 section 4 (no submission without the student's own
 * hand-over)][guardrails: G8 doc override / won unlock; zero-PII audit rows; role gate S and O only]
 * the four application actions over the REAL database as `ops_api_server`.
 */
describe('[T6-M-C3][M3] POST /applications/:id/{resolve-ops-review,unlock-dispute-swap,mark-submitted} and /checklist/:itemId/waive', () => {
  let h: RouteHarness;
  let clock: string;
  const fx = new M3Fixtures();
  const base = '/api/v1/admin/applications';
  const q = (text: string): string => adminSql(text);
  const status = (id: string): string => q(`SELECT status FROM apps.application WHERE id = '${id}'`);
  const note = { note_code: 'STUDENT_REQUEST' };

  beforeAll(async () => {
    clock = fileClock();
    h = await openRouteHarness();
  });
  afterAll(async () => {
    retireStateSince(clock);
    await h?.close();
  });

  describe('resolve-ops-review', () => {
    it('OPS_MANAGER closes an OPS_REVIEW_REQ application as ineligible: CANCELLED_INELIGIBLE, its pending timers cancelled, an audit row of states and codes only', async () => {
      const s = fx.student();
      const app = fx.application(s.id, { status: 'OPS_REVIEW_REQ' });
      q(
        `INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, payload_json, run_at) VALUES ('${randomUUID()}', 'DEADLINE_14D', 'it-p4:${app.id}', '${app.id}', '{}', now() + interval '10 days')`,
      );
      const res = await h.post('OPS_MANAGER', `${base}/${app.id}/resolve-ops-review`, {
        decision: 'CLOSE_INELIGIBLE',
        ...note,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ application_id: app.id, status: 'CANCELLED_INELIGIBLE' });
      expect(status(app.id)).toBe('CANCELLED_INELIGIBLE');
      expect(
        q(
          `SELECT count(*) FROM apps.due_timer WHERE target_id = '${app.id}' AND cancelled_at IS NULL AND fired_at IS NULL`,
        ),
      ).toBe('0');
      const audit = auditText('APPLICATION_OPS_REVIEW_RESOLVED', app.id);
      expect(audit).toContain('"application_status": "CANCELLED_INELIGIBLE"');
      expect(audit).not.toContain(s.id);
    });

    it('any other status is 409 and unchanged; an unknown application is 404; STUDENT_SUPPORT, WIKI_EDITOR and FINANCE_ANALYST are 403; a decision outside the closed set is 400', async () => {
      const s = fx.student();
      const open = fx.application(s.id, { status: 'COLLECTING_DOCS' });
      const wrong = await h.post('SUPER_ADMIN', `${base}/${open.id}/resolve-ops-review`, {
        decision: 'CLOSE_INELIGIBLE',
        ...note,
      });
      expect([wrong.status, wrong.body['code']]).toEqual([409, 'STATE_CONFLICT']);
      expect(status(open.id)).toBe('COLLECTING_DOCS');
      expect(
        (
          await h.post('SUPER_ADMIN', `${base}/${randomUUID()}/resolve-ops-review`, {
            decision: 'CLOSE_INELIGIBLE',
            ...note,
          })
        ).status,
      ).toBe(404);
      const review = fx.application(s.id, { status: 'OPS_REVIEW_REQ' });
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect(
          (
            await h.post(role, `${base}/${review.id}/resolve-ops-review`, {
              decision: 'CLOSE_INELIGIBLE',
              ...note,
            })
          ).status,
          role,
        ).toBe(403);
      for (const bad of [
        { decision: 'RETRY_RESOLUTION', ...note },
        { decision: 'CLOSE_INELIGIBLE', note_code: 'because' },
        { decision: 'CLOSE_INELIGIBLE' },
      ])
        expect((await h.post('SUPER_ADMIN', `${base}/${review.id}/resolve-ops-review`, bad)).status).toBe(
          400,
        );
      expect(status(review.id)).toBe('OPS_REVIEW_REQ');
      expect(auditCountOf('APPLICATION_OPS_REVIEW_RESOLVED', review.id)).toBe(0);
    });
  });

  describe('unlock-dispute-swap', () => {
    const dispute = (orderId: string, state: string | null, activated: boolean): string => {
      const id = randomUUID();
      q(
        `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status, dispute_status, chargeback_activated_at)
           VALUES ('${id}', 'dispute:${id}', 'DISPUTE', '${orderId}', 'IT_P4', 'SUCCEEDED', ${state === null ? 'NULL' : `'${state}'`}, ${activated ? 'now()' : 'NULL'})`,
      );
      return id;
    };
    const activated = (id: string): string =>
      q(
        `SELECT (chargeback_activated_at IS NOT NULL)::text FROM commerce.settlement_obligation WHERE id = '${id}'`,
      );

    /** CB-06's own numerator (`econ/infra/kysely-breaker-inputs.ts cb06()`): the chargebacks of the last 30 days, restricted to one order here. */
    const cb06Chargebacks = (orderId: string): number =>
      Number(
        q(
          `SELECT count(DISTINCT so.order_id) FROM commerce.settlement_obligation so WHERE so.kind = 'DISPUTE' AND so.order_id = '${orderId}' AND so.chargeback_activated_at >= now() - interval '30 days'`,
        ),
      );

    it('a dispute WON after a chargeback keeps the lineage locked until this unlock: it clears the marker of the won dispute and nothing else', async () => {
      const s = fx.student();
      const app = fx.application(s.id);
      const won = dispute(app.orderId, 'won', true);
      const chargebacksBefore = cb06Chargebacks(app.orderId);
      expect(chargebacksBefore).toBe(1);
      const res = await h.post('OPS_MANAGER', `${base}/${app.id}/unlock-dispute-swap`, note);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ application_id: app.id, cleared: 1 });
      // [M-6] the unlock is its own marker: `chargeback_activated_at` (the CB-06 numerator) is NOT rewritten, so an operator cannot un-tick a chargeback from the breaker
      expect(activated(won)).toBe('true');
      expect(
        q(
          `SELECT (swap_unlocked_at IS NOT NULL)::text FROM commerce.settlement_obligation WHERE id = '${won}'`,
        ),
      ).toBe('true');
      expect(cb06Chargebacks(app.orderId)).toBe(chargebacksBefore);
      expect(q(`SELECT dispute_status FROM commerce.settlement_obligation WHERE id = '${won}'`)).toBe('won');
      expect(auditText('APPLICATION_DISPUTE_SWAP_UNLOCKED', app.id)).toContain('"cleared_count": 1');
    });

    it('control: while ANOTHER dispute of the lineage is open the unlock is refused (409 DISPUTE_STILL_OPEN) and the clearing is rolled back; with nothing won there is nothing to unlock', async () => {
      const s = fx.student();
      const app = fx.application(s.id);
      const won = dispute(app.orderId, 'won', true);
      dispute(app.orderId, 'needs_response', true);
      const refused = await h.post('OPS_MANAGER', `${base}/${app.id}/unlock-dispute-swap`, note);
      expect([refused.status, refused.body['code']]).toEqual([409, 'STATE_CONFLICT']);
      expect(activated(won)).toBe('true');
      expect(
        q(`SELECT (swap_unlocked_at IS NULL)::text FROM commerce.settlement_obligation WHERE id = '${won}'`),
      ).toBe('true');
      expect(auditCountOf('APPLICATION_DISPUTE_SWAP_UNLOCKED', app.id)).toBe(0);
      const t = fx.application(fx.student().id);
      dispute(t.orderId, 'won', false);
      expect((await h.post('OPS_MANAGER', `${base}/${t.id}/unlock-dispute-swap`, note)).status).toBe(409);
      expect((await h.post('OPS_MANAGER', `${base}/${randomUUID()}/unlock-dispute-swap`, note)).status).toBe(
        404,
      );
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect((await h.post(role, `${base}/${app.id}/unlock-dispute-swap`, note)).status, role).toBe(403);
    });
  });

  describe('unlock-dispute-swap: the definer reads the legs exactly as parseLegs does (reviewer P2 M-7)', () => {
    /** A won, activated dispute on ANOTHER order that only a usable leg of the application's lineage can reach; the unlock reports how many it cleared. */
    const reach = async (card: string): Promise<{ status: number; cleared: unknown }> => {
      const other = fx.application(fx.student().id);
      const id = randomUUID();
      q(
        `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status, dispute_status, chargeback_activated_at)
           VALUES ('${id}', 'dispute:${id}', 'DISPUTE', '${other.orderId}', 'IT_P4', 'SUCCEEDED', 'won', now())`,
      );
      const legs = `[{"order_id":"${other.orderId}","payment_intent_id":null,"card_cents":${card}}]`;
      const app = fx.application(fx.student().id, { legsJson: legs });
      const res = await h.post('OPS_MANAGER', `${base}/${app.id}/unlock-dispute-swap`, note);
      return { status: res.status, cleared: res.body['cleared'] };
    };

    it('a non-negative safe integer leg reaches the other order (the control, cleared 1); a negative, fractional or beyond-2^53 card_cents is unusable in SQL exactly as parseLegs returns undefined, so nothing is reached (409 nothing to unlock)', async () => {
      expect(parseLegs([{ order_id: 'x', payment_intent_id: null, card_cents: 5 }])).toBeDefined();
      expect(await reach('5')).toEqual({ status: 200, cleared: 1 });
      expect(await reach('0')).toEqual({ status: 200, cleared: 1 });
      for (const bad of ['-1', '1.5', '9007199254740993', '1e400']) {
        const parsed = parseLegs([{ order_id: 'x', payment_intent_id: null, card_cents: Number(bad) }]);
        expect(parsed, `parseLegs ${bad}`).toBeUndefined();
        expect((await reach(bad)).status, `definer ${bad}`).toBe(409);
      }
    });
  });

  describe('mark-submitted', () => {
    const ready = (swapLocked: boolean, itemStatus = 'VALIDATED', status = 'READY_TO_SUBMIT') => {
      const s = fx.student();
      const group = fx.slotGroup(s.id, 'TRANSCRIPT_OF_RECORDS');
      const app = fx.application(s.id, { status, swapLocked });
      fx.checklistItem(app.id, group, { status: itemStatus });
      return { s, app };
    };
    const attestations = (orderId: string): number =>
      Number(
        q(
          `SELECT count(*) FROM compliance.checkout_attestation_log WHERE order_id = '${orderId}' AND kind = 'STAGE6_SUBMITTED'`,
        ),
      );

    it('records the submission once the STUDENT started the guided hand-over: SUBMITTED, the WORM attestation appended in the same transaction, one audit row', async () => {
      const { app, s } = ready(true);
      const res = await h.post('OPS_MANAGER', `${base}/${app.id}/mark-submitted`, {
        ...note,
        note_code: 'STUDENT_CONFIRMED_ON_PORTAL',
        external_application_ref: 'PORTAL-77881',
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ application_id: app.id, status: 'SUBMITTED' });
      expect(status(app.id)).toBe('SUBMITTED');
      expect(q(`SELECT external_application_ref FROM apps.application WHERE id = '${app.id}'`)).toBe(
        'PORTAL-77881',
      );
      expect(attestations(app.orderId)).toBe(1);
      // [ENG-T7 M-0.2b] funnel step 9 is true for an operator's record too: told ONCE, after the commit (the second call below is a 409 and tells nothing)
      expect(h.it$.emitted.filter((e) => e.applicantId === s.id)).toEqual([
        { applicantId: s.id, name: 'portal_submitted' },
      ]);
      const audit = auditText('APPLICATION_MARKED_SUBMITTED', app.id);
      expect(audit).not.toContain('PORTAL-77881');
      expect(audit).toContain('STUDENT_HANDOVER_STARTED');
      // a second call finds a submitted application: 409, no second attestation
      expect((await h.post('SUPER_ADMIN', `${base}/${app.id}/mark-submitted`, note)).status).toBe(409);
      expect(attestations(app.orderId)).toBe(1);
      expect(h.it$.emitted.filter((e) => e.applicantId === s.id)).toHaveLength(1);
    });

    it("control: without the student's own hand-over (no submission pack was generated) the platform does not submit for them: 409 and nothing written", async () => {
      const { app, s } = ready(false);
      const res = await h.post('OPS_MANAGER', `${base}/${app.id}/mark-submitted`, note);
      expect([res.status, res.body['code']]).toEqual([409, 'STATE_CONFLICT']);
      expect(
        h.it$.emitted.filter((e) => e.applicantId === s.id),
        'a refused action tells nobody',
      ).toEqual([]);
      expect(status(app.id)).toBe('READY_TO_SUBMIT');
      expect(attestations(app.orderId)).toBe(0);
      expect(auditCountOf('APPLICATION_MARKED_SUBMITTED', app.id)).toBe(0);
    });

    it('control: from COLLECTING_DOCS with every item validated but no hand-over the answer is the same 409: status unchanged, 0 STAGE6_SUBMITTED rows, 0 audit rows', async () => {
      const { app } = ready(false, 'VALIDATED', 'COLLECTING_DOCS');
      const res = await h.post('OPS_MANAGER', `${base}/${app.id}/mark-submitted`, note);
      expect([res.status, res.body['code']]).toEqual([409, 'STATE_CONFLICT']);
      expect(status(app.id)).toBe('COLLECTING_DOCS');
      expect(attestations(app.orderId)).toBe(0);
      expect(auditCountOf('APPLICATION_MARKED_SUBMITTED', app.id)).toBe(0);
    });

    it("an open mandatory item is 409 (the Stage 6 gates are the student route's own); STUDENT_SUPPORT, WIKI_EDITOR and FINANCE_ANALYST are 403; an unknown application is 404", async () => {
      const { app } = ready(true, 'MISSING');
      expect((await h.post('OPS_MANAGER', `${base}/${app.id}/mark-submitted`, note)).status).toBe(409);
      expect(status(app.id)).toBe('READY_TO_SUBMIT');
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect((await h.post(role, `${base}/${app.id}/mark-submitted`, note)).status, role).toBe(403);
      expect((await h.post('OPS_MANAGER', `${base}/${randomUUID()}/mark-submitted`, note)).status).toBe(404);
    });
  });

  describe('checklist/:itemId/waive', () => {
    const waive = (
      role: 'SUPER_ADMIN' | 'OPS_MANAGER' | 'STUDENT_SUPPORT',
      appId: string,
      itemId: string,
      code = 'SCHOOL_WAIVED',
    ) => h.post(role, `${base}/${appId}/checklist/${itemId}/waive`, { waiver_code: code });

    it('a human waives the one open mandatory item: WAIVED by this admin with a reason, the application becomes READY_TO_SUBMIT in the same transaction', async () => {
      const s = fx.student();
      const group = fx.slotGroup(s.id, 'TRANSCRIPT_OF_RECORDS');
      const app = fx.application(s.id, { status: 'COLLECTING_DOCS' });
      const item = fx.checklistItem(app.id, group);
      const res = await waive('OPS_MANAGER', app.id, item);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ item_id: item, application_status: 'READY_TO_SUBMIT' });
      expect(
        q(
          `SELECT status || '|' || waiver_reason || '|' || (waived_by_admin_id = '${h.admin('OPS_MANAGER').id}') FROM apps.checklist_item WHERE id = '${item}'`,
        ),
      ).toBe('WAIVED|SCHOOL_WAIVED|true');
      expect(status(app.id)).toBe('READY_TO_SUBMIT');
      expect(auditText('CHECKLIST_ITEM_WAIVED', item)).toContain('"waiver_code": "SCHOOL_WAIVED"');
    });

    it('a final item (VALIDATED or WAIVED) is 409; an item of another application is 404; a closed application is 409; a reason outside the closed set is 400; STUDENT_SUPPORT is 403', async () => {
      const s = fx.student();
      const group = fx.slotGroup(s.id, 'TRANSCRIPT_OF_RECORDS');
      const app = fx.application(s.id, { status: 'COLLECTING_DOCS' });
      const done = fx.checklistItem(app.id, group, { status: 'VALIDATED' });
      const open = fx.checklistItem(app.id, fx.slotGroup(s.id, 'CV_RESUME'), { code: 'CV_RESUME' });
      expect((await waive('OPS_MANAGER', app.id, done)).status).toBe(409);
      const other = fx.application(s.id, { status: 'COLLECTING_DOCS' });
      expect((await waive('OPS_MANAGER', other.id, open)).status).toBe(404);
      expect((await waive('OPS_MANAGER', app.id, open, 'because')).status).toBe(400);
      expect((await waive('STUDENT_SUPPORT', app.id, open)).status).toBe(403);
      expect(q(`SELECT status FROM apps.checklist_item WHERE id = '${open}'`)).toBe('MISSING');
      const closed = fx.application(s.id, { status: 'CANCELLED_INELIGIBLE' });
      const closedItem = fx.checklistItem(closed.id, fx.slotGroup(s.id, 'SOP'), { code: 'SOP' });
      expect((await waive('SUPER_ADMIN', closed.id, closedItem)).status).toBe(409);
      expect(q(`SELECT status FROM apps.checklist_item WHERE id = '${closedItem}'`)).toBe('MISSING');
    });
  });
});
