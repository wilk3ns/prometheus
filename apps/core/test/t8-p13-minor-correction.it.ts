import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { copySha256, type CopyKey } from '@prometheus/copy';
import { L0_ACQUIRE_SQL, pgErrorCode, toKysely } from '@prometheus/db';
import { withSuperuserSessions } from '@prometheus/db/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as MinorReack from '../src/modules/commerce/infra/minor-reack.js';
import { KyselyOrderStore } from '../src/modules/commerce/infra/kysely-order-store.js';
import { PaidCommitter } from '../src/modules/commerce/infra/paid-commit.js';
import { auditText, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { openSeatHeadroom, seatsTakenNow, FOUNDING_BETA_ID } from './support/campaign-seats-it.js';
import { adminSql, attestations, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { PASS, call, minorAck, openHarness, type Harness, type Session } from './support/core-it.js';
import { as, functionBefore } from './support/session-as.js';
import { inStepUpTx } from './support/step-up-it.js';
import { submitConfirmation } from './support/submit-confirmation.js';

/** Failing controls: the paid commit without rule 9b, and with the rule as it was before gate R5 (the notice still unanswered). */
const rule9b = vi.hoisted(() => ({ is: 'REAL' }));
vi.mock('../src/modules/commerce/infra/minor-reack.js', async (importOriginal) => {
  const real = await importOriginal<typeof MinorReack>();
  return {
    ...real,
    buyerIsMinorIn: (...a: Parameters<typeof real.buyerIsMinorIn>) =>
      rule9b.is === 'OFF'
        ? Promise.resolve(false)
        : rule9b.is === 'NOTICE_PENDING'
          ? real.minorReackPendingIn(a[0], a[1])
          : real.buyerIsMinorIn(...a),
  };
});

const MINOR_DOB = `${String(new Date().getUTCFullYear() - 16)}-01-15`;
const ADULT_DOB = '1999-03-04';

/** [ENG-T8 M-10, S-3, D-5][ARCHITECT-R4 Q3][migration 0040] an ops correction that makes an adult a minor, over the real routes and roles. */
describe('[T8-P13][M-10][S-3] a profile correction that makes the student a minor', () => {
  let h: Harness;
  let ops: RouteHarness;
  let cat: Catalog;
  let restoreCap: (() => void) | undefined;
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'BETA_PRE_VAT', CAMPAIGNS_ENABLED: 'true' });
    ops = await openRouteHarness();
    cat = await seedCatalog(randomUUID().slice(0, 6));
    restoreCap = openSeatHeadroom(60);
  });
  afterAll(async () => {
    restoreCap?.();
    await ops?.close();
    await h?.close();
  });

  const buyer = (tag: string) => c.buyer(`p13-${tag}-${randomUUID().slice(0, 6)}`);
  const correct = async (s: Session, dob: string, over: Record<string, unknown> = {}) => {
    const r = await ops.signed(
      'OPS_MANAGER',
      'POST',
      `/api/v1/admin/applicants/${s.applicantId}/profile-correction`,
      'PROFILE_CORRECTION',
      {
        applicant_id: s.applicantId,
        dob,
        citizenship_country: 'AZ',
        residence_country: 'AZ',
        minor_notice_ack_at: null,
        minor_notice_copy_sha256: null,
        reason: 'the passport shows another birth date than the one typed at sign-up',
        ...over,
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  };
  const applicant = (s: Session) =>
    db()
      .selectFrom('identity.applicant')
      .select(['minor_notice_ack_at', 'minor_notice_copy_sha256', 'minor_reack_required_at'])
      .where('id', '=', s.applicantId)
      .executeTakeFirstOrThrow();
  const ack = (s: Session, copySha256 = minorAck().copy_sha256) =>
    call(h, 'POST', '/api/v1/me/minor-notice/ack', {
      token: s.accessToken,
      body: { locale: 'en', copy_sha256: copySha256 },
    });
  const me = async (s: Session) =>
    (await call(h, 'GET', '/api/v1/me', { token: s.accessToken })).body['minor_reack_required'];
  const links = async (orderId: string) =>
    (
      await db()
        .selectFrom('commerce.parent_pay_link')
        .select('status')
        .where('order_id', '=', orderId)
        .execute()
    ).map((l) => l.status);
  const parentOrder = async (s: Session, items: Parameters<typeof c.quoteOk>[1]) => {
    const q = await c.quoteOk(s, items);
    const r = await call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: q['quote_id'], replace: true, turnstile_token: PASS },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return String(r.body['order_id']);
  };
  const GUARDIAN = { name: 'Leyla Mammadova', email: 'leyla.guardian@example.com' };
  const orderWithGuardian = async (s: Session, items: Parameters<typeof c.quoteOk>[1]) => {
    const q = await c.quoteOk(s, items);
    return c.order(s, q['quote_id'], { attestations: attestations('en', true), guardian: GUARDIAN });
  };
  const code = async (p: Promise<unknown>) =>
    pgErrorCode(
      await p.then(
        () => undefined,
        (e: unknown) => e,
      ),
    );

  /** A resolved application of `s` whose blueprint asks one document of everybody, one of minors only, and one minor consent form. */
  const resolve = async (s: Session): Promise<string> => {
    const app = await db()
      .selectFrom('apps.application')
      .select(['id', 'program_season_spec_id'])
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t1.program_id)
      .executeTakeFirstOrThrow();
    const blueprint = randomUUID();
    const doc = (requirement_code: string, mandatory_if: string | null) => ({
      requirement_code,
      is_mandatory: true,
      mandatory_if,
      phase: 'SUBMISSION',
      constraints: {},
    });
    const payload = {
      layers: {
        program: { app_window_close_at: '2027-06-30T21:59:00.000Z', translation_waiver_languages: [] },
      },
      documents: [doc('PASSPORT_SCAN', null), doc('BIRTH_CERTIFICATE', 'is_minor')],
      minor_consents: [{ code: 'PARENTAL_CONSENT_PL', phase: 'SUBMISSION' }],
    };
    adminSql(`SET session_replication_role = replica;
      INSERT INTO apps.compiled_blueprint (id, composite_key, program_season_spec_id, origin_equivalency_rule_id, wiki_versions_json, wiki_versions_hash, payload_json, compiler_version)
        VALUES ('${blueprint}', 'p13-${blueprint}', '${app.program_season_spec_id}', '${randomUUID()}', '{}', '${'a'.repeat(64)}', '${JSON.stringify(payload)}', 7);
      SET session_replication_role = origin;
      UPDATE apps.application SET status = 'READY_TO_SUBMIT', compiled_blueprint_id = '${blueprint}' WHERE id = '${app.id}';
      INSERT INTO apps.slot_group (id, applicant_id, requirement_code) VALUES
        ('${randomUUID()}', '${s.applicantId}', 'PASSPORT_SCAN'), ('${randomUUID()}', '${s.applicantId}', 'BIRTH_CERTIFICATE');
      INSERT INTO apps.checklist_item (id, application_id, slot_group_id, requirement_code, is_mandatory, status)
        SELECT gen_random_uuid(), '${app.id}', g.id, g.requirement_code, g.requirement_code = 'PASSPORT_SCAN', CASE WHEN g.requirement_code = 'PASSPORT_SCAN' THEN 'VALIDATED' ELSE 'MISSING' END
          FROM apps.slot_group g WHERE g.applicant_id = '${s.applicantId}'`);
    return app.id;
  };
  const checklist = async (applicationId: string) =>
    (
      await db()
        .selectFrom('apps.checklist_item')
        .select(['requirement_code', 'is_mandatory', 'status'])
        .where('application_id', '=', applicationId)
        .orderBy('requirement_code')
        .execute()
    ).map((i) => `${i.requirement_code}/${String(i.is_mandatory)}/${i.status}`);

  it('the notice is asked again, marketing stops, the open order closes, the paid one stays with a P1, and the checklist grows; the acknowledgement opens the checkout for an order with a guardian', async () => {
    const s = await buyer('all');
    const paid = await c.placeOrder(s, [cat.t1, cat.t3]);
    expect(await c.payStatus(paid.intentId)).toBe('PAID');
    const applicationId = await resolve(s);
    const open = await parentOrder(s, [cat.t2]);
    adminSql(`INSERT INTO identity.consent_record (id, applicant_id, consent_kind, granted, copy_key, copy_sha256, locale)
      VALUES (gen_random_uuid(), '${s.applicantId}', 'MARKETING_EMAIL', true, 'auth.consent.marketing_email', '${'b'.repeat(64)}', 'ru')`);

    // what the operator passes as an acknowledgement is not the student's: it is ignored
    await correct(s, MINOR_DOB, {
      minor_notice_ack_at: '2026-01-01T00:00:00.000Z',
      minor_notice_copy_sha256: minorAck().copy_sha256,
    });

    const a = await applicant(s);
    expect([a.minor_notice_ack_at, a.minor_notice_copy_sha256]).toEqual([null, null]);
    expect(a.minor_reack_required_at).not.toBeNull();
    expect(
      adminSql(
        `SELECT string_agg(consent_kind || '/' || granted || '/' || copy_key || '/' || locale, ',') FROM identity.consent_record WHERE applicant_id = '${s.applicantId}' AND NOT granted`,
      ),
    ).toBe('MARKETING_EMAIL/false/auth.consent.marketing_email/ru');

    // in the correction's own transaction: the link is dead and the close is asked for; the ORDER is still open (only the settlement machine cancels it)
    expect(await links(open)).toEqual(['REVOKED']);
    expect((await c.orderRow(open)).status).toBe('PENDING_PARENT');
    expect((await c.obligations(open)).map((o) => [o.kind, o.reason_code, o.status])).toEqual([
      ['CLOSE_ORDER', 'MINOR_REATTEST', 'PENDING'],
    ]);
    await c.settle();
    const closed = await c.orderRow(open);
    expect([closed.status, closed.close_reason]).toEqual(['CANCELLED', 'MINOR_REATTEST']);

    expect((await c.orderRow(paid.orderId)).status).toBe('PAID');
    expect(
      adminSql(
        `SELECT priority || '/' || status FROM ops.discrepancy_ticket WHERE category = 'MINOR_CORRECTION_PAID_ORDER' AND dedupe_key = 'minor-paid-order:${paid.orderId}'`,
      ),
    ).toBe('P1/OPEN');

    // S-3: the item that is mandatory for a minor, and the consent form; what was validated stays, the application is not ready any more
    expect(await checklist(applicationId)).toEqual([
      'BIRTH_CERTIFICATE/true/MISSING',
      'PARENTAL_CONSENT_PL/true/MISSING',
      'PASSPORT_SCAN/true/VALIDATED',
    ]);
    const app = await db()
      .selectFrom('apps.application')
      .select(['status', 'matched_profile_snapshot_json'])
      .where('id', '=', applicationId)
      .executeTakeFirstOrThrow();
    expect(app.status).toBe('COLLECTING_DOCS');
    expect(app.matched_profile_snapshot_json).toMatchObject({ is_minor: true, citizenship_country: 'AZ' });

    const audit = auditText('PROFILE_CORRECTION', s.applicantId);
    for (const fact of ['"closing_order_count": 1', '"paid_order_count": 1', '"minor_application_count": 2'])
      expect(audit).toContain(fact);
    expect(audit).not.toContain(MINOR_DOB);

    // until the student answers, nothing is quoted or ordered
    expect(await me(s)).toBe(true);
    const refused = await c.quote(s, [cat.t2]);
    expect([refused.status, refused.body['code']]).toEqual([403, 'PROFILE_COMPLETION_REQUIRED']);
    const wrong = await ack(s, 'c'.repeat(64));
    expect([wrong.status, wrong.body['code']]).toEqual([422, 'CONSENT_INVALID']);
    expect(await me(s)).toBe(true);

    for (let i = 0; i < 2; i += 1) {
      const done = await ack(s);
      expect([done.status, done.body]).toEqual([200, { minor_reack_required: false }]);
    }
    expect(await me(s)).toBe(false);
    const after = await applicant(s);
    expect(after.minor_reack_required_at).toBeNull();
    expect(after.minor_notice_ack_at).not.toBeNull();
    expect(
      adminSql(
        `SELECT count(*) FROM identity.consent_record WHERE applicant_id = '${s.applicantId}' AND consent_kind = 'MINOR_NOTICE' AND granted`,
      ),
    ).toBe('1');
    const again = await orderWithGuardian(s, [cat.t2]);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect((await c.orderRow(String(again.body['order_id']))).requires_guardian).toBe(true);
  });

  it('a payment already in flight is refused: the order FAILS without paid_at, the refund waits for approval, ORDER_PAID is settled, and the seat is free for the minor to retake', async () => {
    const s = await buyer('inflight');
    const o = await c.placeOrder(s, [cat.t2, cat.t3]);
    expect((await c.orderRow(o.orderId)).campaign_id).toBe(FOUNDING_BETA_ID);
    const undo = openSeatHeadroom(0); // this order holds the last seat
    try {
      const seats = seatsTakenNow();
      c.fake().confirm(o.intentId, { outcome: 'succeeded' }); // the card was charged; Stripe has not told us yet
      await correct(s, MINOR_DOB);
      expect(await c.payStatus(o.intentId)).toBe('FAILED');
      const row = await c.orderRow(o.orderId);
      expect(row.paid_at).toBeNull();
      const obligations = (await c.obligations(o.orderId)).map(
        (x) => `${x.kind}/${x.status}/${x.reason_code}`,
      );
      expect(obligations).toContain('FULL_REFUND/AWAITING_APPROVAL/MINOR_REATTEST');
      expect(obligations).toContain('ORDER_PAID/SUCCEEDED/MINOR_REATTEST');
      expect(
        obligations.filter((x) => x.startsWith('CLOSE_ORDER/')).every((x) => x.includes('/SUCCEEDED/')),
      ).toBe(true);
      expect(adminSql(`SELECT count(*) FROM apps.application WHERE applicant_id = '${s.applicantId}'`)).toBe(
        '0',
      );
      expect(seatsTakenNow()).toBe(seats - 1);

      expect((await ack(s)).status).toBe(200);
      const retaken = await orderWithGuardian(s, [cat.t2, cat.t3]);
      expect(retaken.status, JSON.stringify(retaken.body)).toBe(201);
      expect((await c.orderRow(String(retaken.body['order_id']))).campaign_id).toBe(FOUNDING_BETA_ID);
      expect(seatsTakenNow()).toBe(seats);
    } finally {
      undo();
    }
  });

  it('FAILING CONTROL: without rule 9b the same in-flight payment makes a contract with a minor nobody asked', async () => {
    const s = await buyer('control');
    const o = await c.placeOrder(s, [cat.t2, cat.t3]);
    c.fake().confirm(o.intentId, { outcome: 'succeeded' });
    await correct(s, MINOR_DOB);
    rule9b.is = 'OFF';
    try {
      expect(await c.payStatus(o.intentId)).toBe('PAID');
    } finally {
      rule9b.is = 'REAL';
    }
  });

  it('[R5][ARCHITECT M-1] a student who answers the notice before the payment lands still has no guardian: the order FAILS with a refund; FAILING CONTROL: judged by the pending notice it is PAID', async () => {
    const inFlight = async (tag: string) => {
      const s = await buyer(tag);
      const o = await c.placeOrder(s, [cat.t2, cat.t3]);
      expect((await c.orderRow(o.orderId)).requires_guardian).toBe(false);
      c.fake().confirm(o.intentId, { outcome: 'succeeded' });
      await correct(s, MINOR_DOB);
      expect((await ack(s)).status).toBe(200);
      expect((await applicant(s)).minor_reack_required_at).toBeNull();
      return o;
    };
    const o = await inFlight('acked');
    expect(await c.payStatus(o.intentId)).toBe('FAILED');
    expect((await c.orderRow(o.orderId)).paid_at).toBeNull();
    expect((await c.obligations(o.orderId)).map((x) => `${x.kind}/${x.status}/${x.reason_code}`)).toContain(
      'FULL_REFUND/AWAITING_APPROVAL/MINOR_REATTEST',
    );

    const control = await inFlight('acked-control');
    rule9b.is = 'NOTICE_PENDING';
    try {
      expect(await c.payStatus(control.intentId)).toBe('PAID');
    } finally {
      rule9b.is = 'REAL';
    }
  });

  it('[R5][ARCHITECT M-4] a locked READY application is not signed off once the student is a minor: the new mandatory items stop the student and the back office; CONTROL: the same two calls submit one of a student who stayed an adult', async () => {
    const submit = async (tag: string, corrected: boolean) => {
      const s = await buyer(tag);
      const paid = await c.placeOrder(s, [cat.t1, cat.t3]);
      expect(await c.payStatus(paid.intentId)).toBe('PAID');
      const id = await resolve(s);
      adminSql(`UPDATE apps.application SET swap_locked_at = now() WHERE id = '${id}'`); // the pack was downloaded
      const status = () => adminSql(`SELECT status FROM apps.application WHERE id = '${id}'`);
      expect(status()).toBe('READY_TO_SUBMIT');
      if (corrected) await correct(s, MINOR_DOB);
      const student = async () => {
        const r = await call(h, 'POST', `/api/v1/applications/${id}/mark-submitted`, {
          token: s.accessToken,
          idem: true,
          body: { confirmation: submitConfirmation() },
        });
        return `${r.status} ${JSON.stringify(r.body)}`;
      };
      const office = async () => {
        const r = await ops.post('OPS_MANAGER', `/api/v1/admin/applications/${id}/mark-submitted`, {
          note_code: 'STUDENT_CONFIRMED_ON_PORTAL',
        });
        return `${r.status} ${JSON.stringify(r.body)}`;
      };
      return { status, student, office };
    };
    const minor = await submit('signoff', true);
    // the birth certificate and the consent form
    expect(await minor.student()).toMatch(/^409 .*2 mandatory documents are not validated/);
    expect(await minor.office()).toMatch(/^409 .*CHECKLIST_OPEN/);
    expect(minor.status()).not.toBe('SUBMITTED');

    const adult = await submit('signoff-adult', false);
    expect(await adult.student()).toMatch(/^200 .*SUBMITTED/);
    const byOffice = await submit('signoff-office', false);
    expect(await byOffice.office()).toMatch(/^200 /);
    expect(byOffice.status()).toBe('SUBMITTED');
  });

  it('[R5][D-5] marketing is not granted again while the notice is unanswered, alone or beside a withdrawal; a withdrawal is accepted; CONTROL: before the correction and after the answer the same request is', async () => {
    const s = await buyer('marketing');
    const put = async (...consents: ReadonlyArray<readonly ['EMAIL' | 'TELEGRAM', boolean]>) => {
      const r = await call(h, 'PUT', '/api/v1/account/consents', {
        token: s.accessToken,
        body: {
          locale: 'en',
          consents: consents.map(([channel, granted]) => {
            const copy_key = `auth.consent.marketing_${channel.toLowerCase()}` as CopyKey;
            return {
              kind: `MARKETING_${channel}`,
              granted,
              copy_key,
              copy_sha256: copySha256('en', copy_key),
            };
          }),
        },
      });
      return [r.status, r.body['code'] ?? r.body['consents']];
    };
    const state = (email: boolean, telegram: boolean) => [
      200,
      { MARKETING_EMAIL: email, MARKETING_TELEGRAM: telegram, MARKETING_WHATSAPP: false },
    ];
    const refused = [422, 'MINOR_NOTICE_ACK_REQUIRED'];
    expect(await put(['EMAIL', true])).toEqual(state(true, false));
    await correct(s, MINOR_DOB);
    expect(await put(['EMAIL', true])).toEqual(refused);
    expect(await put(['EMAIL', false], ['TELEGRAM', true])).toEqual(refused);
    expect(await put(['EMAIL', false])).toEqual(state(false, false));
    expect((await ack(s)).status).toBe(200);
    expect(await put(['EMAIL', true])).toEqual(state(true, false));
  });

  it('an order paid by credits alone is cancelled, not failed: the credits go back and its ORDER_PAID settles', async () => {
    const s = await buyer('zero');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 100_000);
    const delayed = vi
      .spyOn(PaidCommitter.prototype, 'paidIn')
      .mockResolvedValueOnce({ kind: 'TRANSIENT', reason: 'IT_DELAY' });
    const o = await c.placeOrder(s, [cat.t2, cat.t3]);
    delayed.mockRestore();
    expect([o.gross, (await c.orderRow(o.orderId)).status]).toEqual([0n, 'PENDING_PAYMENT']);
    await correct(s, MINOR_DOB);
    await c.makeDue();
    await c.settle();
    const row = await c.orderRow(o.orderId);
    expect([row.status, row.close_reason, row.paid_at]).toEqual(['CANCELLED', 'MINOR_REATTEST', null]);
    expect((await c.heads(s.applicantId)).filter((x) => x.status === 'RESERVED')).toEqual([]);
    expect(
      (await c.obligations(o.orderId))
        .filter((x) => x.kind === 'ORDER_PAID')
        .map((x) => [x.status, x.reason_code]),
    ).toEqual([['SUCCEEDED', 'MINOR_REATTEST']]);
  });

  it('a correction that lands between the checkout reading its buyer and its transaction still refuses the order', async () => {
    const s = await buyer('race');
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    const stale = await h.runtime.commerce.orders.readBuyer(s.applicantId);
    await correct(s, MINOR_DOB);
    const read = vi.spyOn(KyselyOrderStore.prototype, 'readBuyer').mockResolvedValue(stale);
    try {
      const r = await c.order(s, q['quote_id']);
      expect([r.status, r.body['code']]).toEqual([403, 'PROFILE_COMPLETION_REQUIRED']);
    } finally {
      read.mockRestore();
    }
    expect(adminSql(`SELECT count(*) FROM commerce."order" WHERE applicant_id = '${s.applicantId}'`)).toBe(
      '0',
    );
  });

  it('a correction that keeps an adult an adult touches no order; one that makes a pending minor an adult again asks nothing more', async () => {
    const s = await buyer('adult');
    const o = await c.placeOrder(s, [cat.t2, cat.t3]);
    await correct(s, ADULT_DOB);
    expect((await applicant(s)).minor_reack_required_at).toBeNull();
    expect(await c.obligations(o.orderId)).toEqual([]);

    await correct(s, MINOR_DOB);
    const first = (await applicant(s)).minor_reack_required_at;
    expect(first).not.toBeNull();
    // a second correction of a student who still owes the answer: the request stays the first one's
    await correct(s, `${String(new Date().getUTCFullYear() - 15)}-01-15`);
    expect((await applicant(s)).minor_reack_required_at).toEqual(first);
    await correct(s, ADULT_DOB);
    expect((await applicant(s)).minor_reack_required_at).toBeNull();
  });

  describe('the definers of 0040 by themselves', () => {
    const revoke = (who: 'OPS_MANAGER' | 'SUPER_ADMIN', orders: readonly string[], l0 = true) =>
      inStepUpTx(ops.it$, ops.admin(who), 'PROFILE_CORRECTION', async (tx, stored) => {
        const trx = toKysely(tx.scope);
        if (l0) await sql.raw(L0_ACQUIRE_SQL).execute(trx);
        await sql`SELECT commerce.api_revoke_links_of_orders(${stored.adminId}::uuid, ${stored.sha}::bpchar, ${orders}::uuid[])`.execute(
          trx,
        );
      });

    it('commerce.api_revoke_links_of_orders refuses the orders of a student this transaction did not correct, and any call without L0; the link stays', async () => {
      const s = await buyer('foreign');
      const open = await parentOrder(s, [cat.t2, cat.t3]);
      expect(await code(revoke('OPS_MANAGER', [open]))).toBe('42501');
      expect(await code(revoke('OPS_MANAGER', [open], false))).toBe('55000');
      expect(await links(open)).toEqual(['ACTIVE']);
    });

    it('apps.api_mark_snapshots_minor refuses a student this transaction did not correct', async () => {
      const s = await buyer('snapshot');
      const mark = inStepUpTx(ops.it$, ops.admin('OPS_MANAGER'), 'PROFILE_CORRECTION', async (tx, stored) => {
        await sql`SELECT apps.api_mark_snapshots_minor(${stored.adminId}::uuid, ${stored.sha}::bpchar, ${s.applicantId}::uuid)`.execute(
          toKysely(tx.scope),
        );
      });
      expect(await code(mark)).toBe('42501');
    });

    it('apps.api_minor_slot_group refuses a student this transaction did not correct, and writes no group; the login itself has no write on slot_group beyond the lock (ruling P2-2)', async () => {
      const s = await buyer('slot');
      const write = inStepUpTx(
        ops.it$,
        ops.admin('OPS_MANAGER'),
        'PROFILE_CORRECTION',
        async (tx, stored) => {
          await sql`SELECT * FROM apps.api_minor_slot_group(${stored.adminId}::uuid, ${stored.sha}::bpchar, ${s.applicantId}::uuid, ${randomUUID()}::uuid, 'PASSPORT_SCAN', '{}'::jsonb)`.execute(
            toKysely(tx.scope),
          );
        },
      );
      expect(await code(write)).toBe('42501');
      expect(
        await code(
          sql`INSERT INTO apps.slot_group (id, applicant_id, requirement_code) VALUES (${randomUUID()}::uuid, ${s.applicantId}::uuid, 'PASSPORT_SCAN')`.execute(
            ops.it$.db,
          ),
        ),
      ).toBe('42501');
      expect(adminSql(`SELECT count(*) FROM apps.slot_group WHERE applicant_id = '${s.applicantId}'`)).toBe(
        '0',
      );
    });

    it('identity.ack_minor_notice is false with nothing pending, and the ops-api may not answer for the student; app_core cannot write the request itself', async () => {
      const s = await buyer('ack');
      const { rows } = await sql<{ done: boolean }>`
        SELECT identity.ack_minor_notice(${s.applicantId}::uuid, ${minorAck().copy_sha256}::bpchar) AS done`.execute(
        db(),
      );
      expect(rows).toEqual([{ done: false }]);
      expect(
        await code(
          sql`SELECT identity.ack_minor_notice(${s.applicantId}::uuid, ${minorAck().copy_sha256}::bpchar)`.execute(
            ops.it$.db,
          ),
        ),
      ).toBe('42501');
      await correct(s, MINOR_DOB);
      expect(
        await code(
          sql`UPDATE identity.applicant SET minor_reack_required_at = NULL, minor_notice_ack_at = now() WHERE id = ${s.applicantId}::uuid`.execute(
            db(),
          ),
        ),
      ).toBe('23514');
    });

    it('[R5-H1] the ops-api login enqueues a CLOSE_ORDER only as the correction does: under its own key, PENDING, bare, for an open order without a guardian of the student this transaction corrected', async () => {
      const s = await buyer('guard');
      const o = await c.placeOrder(s, [cat.t2, cat.t3]);
      const paid = await c.placeOrder(await buyer('guard-paid'), [cat.t2, cat.t3]);
      expect(await c.payStatus(paid.intentId)).toBe('PAID');
      const good = {
        dedupe_key: `close:${o.orderId}`,
        kind: 'CLOSE_ORDER',
        order_id: o.orderId,
        order_item_id: null as string | null,
        payment_intent_id: null as string | null,
        amount_eur_cents: null as string | null,
        reason_code: 'MINOR_REATTEST',
        status: 'PENDING',
      };
      const insert = (over: Partial<typeof good> = {}): string => {
        const row = { ...good, ...over };
        return `INSERT INTO commerce.settlement_obligation (id, ${Object.keys(row).join(', ')}) VALUES (gen_random_uuid(), ${Object.values(
          row,
        )
          .map((v) => (v === null ? 'NULL' : `'${v}'`))
          .join(', ')})`;
      };
      /** The student (of the paid order too) corrected by this very transaction. */
      const corrected = `UPDATE identity.applicant SET minor_notice_ack_at = NULL, minor_notice_copy_sha256 = NULL, minor_reack_required_at = now()
         WHERE id IN (SELECT applicant_id FROM commerce."order" WHERE id IN ('${o.orderId}', '${paid.orderId}'))`;
      const REFUSED = '42501 OBLIGATION_ROW_FORBIDDEN';
      const old = functionBefore('2026122400042', 'commerce.guard_so_ops_insert');
      await withSuperuserSessions(1, async ([session]) => {
        if (session === undefined) throw new Error('no session');
        const ops = (statement: string, over: { rows?: string; setup?: string } = {}) =>
          as(session, 'ops_api_server', statement, { rows: corrected, ...over });
        expect(await ops(insert())).toBe('ACCEPTED');
        const refused: ReadonlyArray<[string, string, string?]> = [
          ['the buyer was not corrected', insert(), 'SELECT 1'],
          [
            'corrected by an earlier transaction',
            insert(),
            corrected.replace('now()', `now() - interval '1 second'`),
          ],
          [
            'the order asks for a guardian',
            insert(),
            `${corrected}; UPDATE commerce."order" SET requires_guardian = true WHERE id = '${o.orderId}'`,
          ],
          [
            'the order is closed',
            insert(),
            `${corrected}; UPDATE commerce."order" SET status = 'CANCELLED' WHERE id = '${o.orderId}'`,
          ],
          ['the order is paid', insert({ order_id: paid.orderId, dedupe_key: `close:${paid.orderId}` })],
          ['the key of another order', insert({ dedupe_key: `close:${randomUUID()}` })],
          ['the key of a receipt', insert({ dedupe_key: `mail:receipt:${o.orderId}` })],
          ...['SUCCEEDED', 'VENDOR_PENDING', 'MANUAL_PAYOUT_REQUIRED'].map((status): [string, string] => [
            `already ${status}`,
            insert({ status }),
          ]),
          ['an amount', insert({ amount_eur_cents: '100' })],
          ['a PaymentIntent', insert({ payment_intent_id: o.intentId })],
          ['an order item', insert({ order_item_id: randomUUID() })],
        ];
        for (const [what, statement, rows] of refused) {
          const over = rows === undefined ? {} : { rows };
          expect(await ops(statement, over), what).toBe(REFUSED);
          // FAILING CONTROL: the guard of 0040 lets every one of them past; what is left then is the table's own foreign key
          expect(await ops(statement, { ...over, setup: old }), what).not.toContain('42501');
          expect(await as(session, 'app_core', statement, { rows: rows ?? corrected }), what).not.toContain(
            '42501',
          );
        }
        expect(await ops(insert({ reason_code: 'CART_EDIT' }))).toBe('42501 OBLIGATION_KIND_FORBIDDEN');
      });
      // and over the real login, with nothing corrected
      expect(await code(sql.raw(insert()).execute(ops.it$.db))).toBe('42501');
      expect(await c.obligations(o.orderId)).toEqual([]);
    });
  });
});
