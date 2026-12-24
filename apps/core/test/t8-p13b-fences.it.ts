import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAsOpsApi, type Database } from '@prometheus/db';
import { adminSql, withSuperuserSessions } from '@prometheus/db/testing';
import { sha256Hex } from '@prometheus/kernel';
import { TIMER_KINDS, type TimerKind } from '../src/modules/apps/app/due-timers.js';
import { openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { seedCatalog } from './support/commerce-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { M3Fixtures } from './support/m3-fixtures.js';
import { hex64 } from './support/money-fixtures.js';
import { opsApiLoginOptions } from './support/ops-api-it.js';
import { as } from './support/session-as.js';

/**
 * [ENG-T8 P13b, reviewer R3 M-5][ARCHITECT-R3-STEPUP-RULING][migration 0041] What the ops-api's login may insert into the evidence log, the outbox and the timers, and
 * change on a timer, is what its own routes write [ARCHITECT-P13b-FLAGS-RULING]. The accepted shapes over the real routes are `t6-mc3-p4-applications.it.ts` (stage 6), `t6-mc3-p4-resolution.it.ts`
 * (the staff push) and, for the timers, here. And: the VAT-evidence link that stays (P13b condition).
 */
const lit = (v: string | null): string => (v === null ? 'NULL' : `'${v.replaceAll("'", "''")}'`);
const HEX = 'cd'.repeat(32);
/** The kinds whose target is an application: what an operator's submission or closing ends. */
const OF_AN_APPLICATION: readonly TimerKind[] = [
  'DEADLINE_14D',
  'DEADLINE_72H',
  'APP_DEADLINE',
  'PORTAL_CHECK_7D',
  'BLUEPRINT_COLD_ESCALATE',
];

const applicantRowOf = (id: string): string =>
  `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac) VALUES ('${id}', '${id}@it.example.eu', '${sha256Hex(id)}', '${sha256Hex(`a${id}`)}')`;

describe('[ENG-T8 P13b][M-5] the insert fences of the ops-api login', () => {
  let opsDb: Database;
  beforeAll(async () => {
    opsDb = await connectAsOpsApi(opsApiLoginOptions('it-p13b-fences', 1));
  });
  afterAll(async () => {
    await opsDb?.destroy();
  });

  describe('trg_attestation_ops_guard: compliance.checkout_attestation_log', () => {
    const insert = (kind: string): string =>
      `INSERT INTO compliance.checkout_attestation_log (id, order_id, kind, locale, field_digests_json, prev_record_sha256, record_sha256)
         VALUES (gen_random_uuid(), gen_random_uuid(), '${kind}', 'en', '{}', '${HEX}', '${HEX}')`;
    const kinds = (): string[] =>
      [
        ...adminSql(
          `SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'compliance.checkout_attestation_log'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%kind = ANY%'`,
        ).matchAll(/'([A-Z0-9_]+)'::text/g),
      ].map((m) => m[1] ?? '');

    it('every kind the table knows but STAGE6_SUBMITTED is refused, the real login included; app_core and the login with the fence removed (FAILING CONTROL) get past it', async () => {
      expect(kinds().sort()).toEqual(['ATTESTATION', 'DELIVERY_PROOF', 'STAGE6_SUBMITTED']);
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        for (const kind of kinds()) {
          const refused = 'ATTESTATION_KIND_FORBIDDEN';
          if (kind === 'STAGE6_SUBMITTED')
            expect(await as(s, 'ops_api_server', insert(kind)), kind).not.toContain(refused);
          else {
            expect(await as(s, 'ops_api_server', insert(kind)), kind).toContain(refused);
            expect(
              await as(s, 'ops_api_server', insert(kind), {
                setup: 'DROP TRIGGER trg_attestation_ops_guard ON compliance.checkout_attestation_log',
              }),
              kind,
            ).not.toContain(refused);
          }
          expect(await as(s, 'app_core', insert(kind)), kind).not.toContain(refused);
        }
      });
      await expect(sql.raw(insert('ATTESTATION')).execute(opsDb)).rejects.toThrow(
        'ATTESTATION_KIND_FORBIDDEN',
      );
    });
  });

  describe('trg_outbox_ops_guard: msg.outbox', () => {
    const applicant = randomUUID();
    const message = randomUUID();
    const studentMessage = randomUUID();
    const rows = [message, studentMessage]
      .map(
        (id) =>
          `INSERT INTO msg.conversation_message (id, thread_id, applicant_id, channel, direction, content_scrubbed, admin_user_id, idempotency_key)
             VALUES ('${id}', '${randomUUID()}', '${applicant}', 'WEB', ${id === message ? `'OUTBOUND_HUMAN', 'x', '${randomUUID()}'` : `'INBOUND', 'x', NULL`}, 'it:${id}')`,
      )
      .join(';');
    const good = {
      idempotency_key: `staff-tg:${message}`,
      delivery_group_key: null as string | null,
      applicant_id: applicant,
      order_id: null as string | null,
      application_id: null as string | null,
      recipient_role: 'APPLICANT',
      channel: 'TELEGRAM',
      purpose: 'TRANSACTIONAL',
      recipient_hmac: HEX,
      recipient_override_ciphertext: null as string | null,
      template_key: 'staff.message',
      locale: 'en',
      payload_json: JSON.stringify({ conversation_message_id: message }),
    };
    const insert = (over: Partial<typeof good> = {}): string => {
      const row = { ...good, ...over };
      return `INSERT INTO msg.outbox (id, ${Object.keys(row).join(', ')}) VALUES (gen_random_uuid(), ${Object.values(row).map(lit).join(', ')})`;
    };
    /** Each differs from the good row in one thing an attacker would want. */
    const forbidden: Readonly<Record<string, Partial<typeof good>>> = {
      'an e-mail': { channel: 'EMAIL' },
      'a marketing purpose': { purpose: 'MARKETING' },
      'another recipient role': { recipient_role: 'GUARDIAN' },
      'an address of its own choice': { recipient_override_ciphertext: '\\x00' },
      'another template': { template_key: 'receipt' },
      'the message of another applicant': { applicant_id: randomUUID() },
      'a message that does not exist': {
        payload_json: JSON.stringify({
          conversation_message_id: HEX.slice(0, 8) + '-0000-4000-8000-000000000000',
        }),
        idempotency_key: `staff-tg:${HEX.slice(0, 8)}-0000-4000-8000-000000000000`,
      },
      'a message the student wrote': {
        payload_json: JSON.stringify({ conversation_message_id: studentMessage }),
        idempotency_key: `staff-tg:${studentMessage}`,
      },
      'a payload with one more member': {
        payload_json: JSON.stringify({ conversation_message_id: message, text: 'pay here' }),
      },
      'no message at all': { payload_json: '{}' },
      'the idempotency key of a receipt': { idempotency_key: `receipt:${randomUUID()}` },
      'a delivery group': { delivery_group_key: 'receipt' },
      'an order': { order_id: randomUUID() },
      'an application': { application_id: randomUUID() },
    };

    it('the staff push of the login is accepted; each row that differs in one thing is refused; the same rows pass for app_core and with the fence removed (FAILING CONTROL)', async () => {
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        const applicantRow = `${rows}; ${applicantRowOf(applicant)}`;
        const got = await as(s, 'ops_api_server', insert(), { rows: applicantRow });
        expect(got).toBe('ACCEPTED');
        for (const [what, over] of Object.entries(forbidden)) {
          expect(await as(s, 'ops_api_server', insert(over), { rows }), what).toContain(
            'OUTBOX_ROW_FORBIDDEN',
          );
          expect(await as(s, 'app_core', insert(over), { rows }), what).not.toContain('OUTBOX_ROW_FORBIDDEN');
          expect(
            await as(s, 'ops_api_server', insert(over), {
              rows,
              setup: 'DROP TRIGGER trg_outbox_ops_guard ON msg.outbox',
            }),
            what,
          ).not.toContain('OUTBOX_ROW_FORBIDDEN');
        }
      });
      await expect(
        sql.raw(insert({ channel: 'EMAIL', template_key: 'receipt' })).execute(opsDb),
      ).rejects.toThrow('OUTBOX_ROW_FORBIDDEN');
    });
  });

  describe('trg_due_timer_ops_guard and trg_due_timer_ops_update_guard: apps.due_timer', () => {
    const REFUSED_INSERT = '42501 DUE_TIMER_ROW_FORBIDDEN';
    const REFUSED_UPDATE = '42501 DUE_TIMER_UPDATE_FORBIDDEN';
    const q = (text: string): string => adminSql(text);
    /** One timer by its key: `kind|target|payload|run_at` and whether it still waits. */
    const timer = (key: string): string =>
      q(
        `SELECT kind || '|' || target_id || '|' || payload_json || '|' || run_at || '|' || CASE WHEN fired_at IS NOT NULL THEN 'fired' WHEN cancelled_at IS NOT NULL THEN 'cancelled' ELSE 'live' END
           FROM apps.due_timer WHERE dedupe_key = '${key}'`,
      );

    describe('T1: the real routes that arm, move, fire or cancel a timer pass both fences', () => {
      let h: RouteHarness;
      let clock: string;
      const fx = new M3Fixtures();
      const base = '/api/v1/admin';
      beforeAll(async () => {
        clock = fileClock();
        h = await openRouteHarness({
          payments: {
            listDisputes: () => Promise.resolve([]),
            listRefunds: () => Promise.resolve([]),
          },
        });
      });
      afterAll(async () => {
        retireStateSince(clock);
        q(`DELETE FROM ops.sibling_card_override WHERE order_id = ANY ('{${fx.orders.join(',')}}'::uuid[])`);
        await h?.close();
      });
      const expiryOf = (creditId: string): string =>
        q(`SELECT expires_at FROM commerce.credit_ledger WHERE id = '${creditId}'`);
      const resolution = (obligationId: string, over: Record<string, unknown>) =>
        h.signed(
          'SUPER_ADMIN',
          'POST',
          `${base}/settlement-obligations/${obligationId}/resolve`,
          'SETTLEMENT_RESOLVE',
          {
            obligation_id: obligationId,
            action: 'CLAIM',
            resolution: null,
            external_ref: null,
            note_code: 'CLAIM_FOR_WIRE_EXECUTION',
            ticket_ref: null,
            payee_verified_same_as_payer: false,
            ...over,
          },
        );

      it('a sibling-hold release arms CREDIT_EXPIRY under the root, at the expiry of the root', async () => {
        const card = hex64();
        const [referrer, referee] = [fx.applicant(), fx.applicant()];
        fx.signal(referrer, card, hex64());
        fx.signal(referee, card, hex64());
        const order = fx.order({ applicantId: referee, season: 'S2026' });
        const root = fx.heldReward(referrer, order);
        const res = await h.signed(
          'OPS_MANAGER',
          'POST',
          `${base}/orders/${order}/resolve-sibling-hold`,
          'SIBLING_CARD_OVERRIDE',
          { order_id: order, reason: 'checked with the family by phone: siblings on one card' },
        );
        expect([res.status, res.body]).toEqual([200, { order_id: order, released: 1 }]);
        expect(timer(`credit-expiry:${root}`)).toBe(`CREDIT_EXPIRY|${root}|{}|${expiryOf(root)}|live`);
      });

      it('SETTLE of the refund of a FAILED order arms CREDIT_EXPIRY under the released HEAD, which is not the root and expires later, and fires the drive of the obligation', async () => {
        const pi = `pi_it_${randomUUID().replaceAll('-', '')}`;
        const applicant = fx.applicant();
        const order = fx.order({ status: 'FAILED', applicantId: applicant, pi });
        const [root, reserved] = [randomUUID(), randomUUID()];
        q(
          `SELECT commerce.credit_earn('${root}', '${applicant}', 'SWAP_CREDIT', 'AVAILABLE', 2000, 'S2026', 'PRE_PREFILL_SWAP_CREDIT');
           SELECT commerce.credit_reserve('${root}', '${reserved}', NULL, 2000, '${order}');
           SET session_replication_role = replica;
           UPDATE commerce.credit_ledger SET created_at = created_at - interval '2 days' WHERE id = '${reserved}'`, // held for two days: the release gives them back
        );
        const { obligationId } = fx.manualPayout({ orderId: order, pi, kind: 'FULL_REFUND' });
        q(
          `INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, run_at)
             VALUES (gen_random_uuid(), 'COMMERCE_DRIVE', 'drive:${obligationId}', '${obligationId}', now() + interval '1 day') ON CONFLICT (dedupe_key) DO NOTHING`,
        );
        expect(timer(`drive:${obligationId}`)).toMatch(/\|live$/);
        expect((await resolution(obligationId, {})).status).toBe(200);
        const done = await resolution(obligationId, {
          action: 'SETTLE',
          resolution: 'PAID_MANUALLY',
          external_ref: 'wise:123456789',
          note_code: 'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
          payee_verified_same_as_payer: true,
        });
        expect([done.status, done.body['credits_released']], JSON.stringify(done.body)).toEqual([200, true]);
        const head = q(
          `SELECT id FROM commerce.credit_head WHERE root_id = '${root}' AND status = 'AVAILABLE'`,
        );
        expect(head).toMatch(/^[0-9a-f-]{36}$/);
        expect(head).not.toBe(root);
        expect(expiryOf(head)).not.toBe(expiryOf(root));
        expect(timer(`credit-expiry:${head}`)).toBe(`CREDIT_EXPIRY|${root}|{}|${expiryOf(head)}|live`);
        expect(timer(`drive:${obligationId}`)).toMatch(/\|fired$/);
      });

      it('mark-submitted of an application the school does not e-mail about cancels its deadline timers and arms the first PORTAL_CHECK_7D, seven days from now', async () => {
        const s = fx.student();
        const app = fx.application(s.id, { status: 'READY_TO_SUBMIT', swapLocked: true });
        fx.checklistItem(app.id, fx.slotGroup(s.id, 'TRANSCRIPT_OF_RECORDS'), { status: 'VALIDATED' });
        // a program the catalogue has: the route updates the row twice, so its keys are checked
        const { t1 } = await seedCatalog(randomUUID().slice(0, 6));
        const deadlines = ['DEADLINE_14D', 'DEADLINE_72H', 'APP_DEADLINE'];
        q(
          `UPDATE apps.application SET sends_email_notifications = false, portal_reminders_enabled = true, program_id = '${t1.program_id}', program_season_spec_id = (SELECT id FROM wiki.program_season_spec WHERE program_id = '${t1.program_id}') WHERE id = '${app.id}';
           INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, run_at)
             SELECT gen_random_uuid(), k, 'it-fence:' || k || ':${app.id}', '${app.id}', now() + interval '10 days' FROM unnest('{${deadlines.join(',')}}'::text[]) k`,
        );
        const res = await h.post('OPS_MANAGER', `${base}/applications/${app.id}/mark-submitted`, {
          note_code: 'STUDENT_CONFIRMED_ON_PORTAL',
        });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(timer(`portal-check:${app.id}:1`)).toMatch(
          new RegExp(`^PORTAL_CHECK_7D\\|${app.id}\\|\\{"n": 1\\}\\|.*\\|live$`),
        );
        expect(
          q(
            `SELECT run_at - now() BETWEEN interval '6 days 23 hours' AND interval '7 days 1 hour' FROM apps.due_timer WHERE dedupe_key = 'portal-check:${app.id}:1'`,
          ),
        ).toBe('t');
        for (const kind of deadlines)
          expect(timer(`it-fence:${kind}:${app.id}`), kind).toMatch(/\|cancelled$/);
      });

      it('closing an application as ineligible cancels every kind of timer an application can have', async () => {
        const app = fx.application(fx.student().id, { status: 'OPS_REVIEW_REQ' });
        q(
          `INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, run_at)
             SELECT gen_random_uuid(), k, 'it-fence:' || k || ':${app.id}', '${app.id}', now() + interval '10 days' FROM unnest('{${OF_AN_APPLICATION.join(',')}}'::text[]) k`,
        );
        const res = await h.post('OPS_MANAGER', `${base}/applications/${app.id}/resolve-ops-review`, {
          decision: 'CLOSE_INELIGIBLE',
          note_code: 'STUDENT_REQUEST',
        });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        for (const kind of OF_AN_APPLICATION)
          expect(timer(`it-fence:${kind}:${app.id}`), kind).toMatch(/\|cancelled$/);
      });

      it('a self-approved refund arms the drive of its obligation, and retry-now pulls a drive in backoff forward', async () => {
        const order = fx.order();
        const res = await h.signed(
          'SUPER_ADMIN',
          'POST',
          `${base}/orders/${order}/refund`,
          'MANUAL_REFUND_REQUEST',
          {
            request_id: randomUUID(),
            order_id: order,
            amount_eur_cents: 5_000,
            reason_code: 'TECH_FAILURE_VOICE_OR_VAULT',
          },
        );
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        const id = q(
          `SELECT id FROM commerce.settlement_obligation WHERE order_id = '${order}' AND kind = 'PARTIAL_REFUND'`,
        );
        const key = `drive:${id}`;
        expect(timer(key)).toMatch(new RegExp(`^COMMERCE_DRIVE\\|${id}\\|\\{\\}\\|.*\\|live$`));
        q(
          `UPDATE commerce.settlement_obligation SET consecutive_failures = 3 WHERE id = '${id}';
           UPDATE apps.due_timer SET run_at = now() + interval '1 hour' WHERE dedupe_key = '${key}'`,
        );
        const retried = await h.signed(
          'OPS_MANAGER',
          'POST',
          `${base}/settlement-obligations/${id}/retry-now`,
          'SETTLEMENT_RESOLVE',
          {
            obligation_id: id,
            action: 'RETRY_NOW',
            resolution: null,
            external_ref: null,
            note_code: 'RETRY_AFTER_CAUSE_FIXED',
            ticket_ref: 'OPS-4711',
            payee_verified_same_as_payer: false,
          },
        );
        expect(retried.status, JSON.stringify(retried.body)).toBe(200);
        expect(q(`SELECT run_at <= now() FROM apps.due_timer WHERE dedupe_key = '${key}'`)).toBe('t');
      });

      it('[R5][ARCHITECT M-6] a refund that a second admin approves, a mail that is sent again and a minor correction each arm the drive of their obligation', async () => {
        const armed = (obligationId: string): void =>
          expect(timer(`drive:${obligationId}`)).toMatch(
            new RegExp(`^COMMERCE_DRIVE\\|${obligationId}\\|\\{\\}\\|.*\\|live$`),
          );
        const obligationOf = (order: string, kind: string): string =>
          q(`SELECT id FROM commerce.settlement_obligation WHERE order_id = '${order}' AND kind = '${kind}'`);

        const refunded = fx.order();
        const requestId = randomUUID();
        const amount = 20_000;
        const asked = await h.signed(
          'OPS_MANAGER',
          'POST',
          `${base}/orders/${refunded}/refund`,
          'MANUAL_REFUND_REQUEST',
          {
            request_id: requestId,
            order_id: refunded,
            amount_eur_cents: amount,
            reason_code: 'TECH_FAILURE_VOICE_OR_VAULT',
          },
        );
        expect(asked.status, JSON.stringify(asked.body)).toBe(201);
        const refund = obligationOf(refunded, 'PARTIAL_REFUND');
        expect(timer(`drive:${refund}`)).toBe('');
        const second = await h.another('SUPER_ADMIN');
        const approved = await h.signed(
          second,
          'POST',
          `${base}/refund-requests/${requestId}/approve`,
          'REFUND_APPROVE',
          {
            request_id: requestId,
            group_key: q(`SELECT group_key FROM commerce.refund_approval_request WHERE id = '${requestId}'`),
            amount_eur_cents: amount,
          },
        );
        expect([approved.status, approved.body['newly_approved']], JSON.stringify(approved.body)).toEqual([
          200, 1,
        ]);
        armed(refund);

        const { obligationId } = fx.manualPayout();
        const mailed = await h.signed(
          'OPS_MANAGER',
          'POST',
          `${base}/settlement-obligations/${obligationId}/mail-resend`,
          'OPS_MAIL_RESEND',
          { source_obligation_id: obligationId, template: 'manual' },
        );
        expect([mailed.status, mailed.body['enqueued']], JSON.stringify(mailed.body)).toEqual([200, true]);
        armed(String(mailed.body['obligation_id']));

        const student = fx.student();
        q(
          `UPDATE identity.applicant SET profile_completed_at = now(), status = 'ACTIVE_APPLICANT', minor_notice_ack_at = NULL, minor_notice_copy_sha256 = NULL WHERE id = '${student.id}'`,
        );
        const open = fx.order({ status: 'PENDING_PAYMENT', applicantId: student.id });
        const corrected = await h.signed(
          'OPS_MANAGER',
          'POST',
          `${base}/applicants/${student.id}/profile-correction`,
          'PROFILE_CORRECTION',
          {
            applicant_id: student.id,
            dob: `${String(new Date().getUTCFullYear() - 16)}-01-15`,
            citizenship_country: 'AZ',
            residence_country: 'AZ',
            minor_notice_ack_at: null,
            minor_notice_copy_sha256: null,
            reason: 'the passport shows another birth date than the one typed at sign-up',
          },
        );
        expect(corrected.status, JSON.stringify(corrected.body)).toBe(200);
        armed(obligationOf(open, 'CLOSE_ORDER'));
      });
    });

    /** The rows the direct inserts are judged against. `root` was superseded by `head`, which expires later; `rootB` is another person's credit. */
    const id = {
      obligation: randomUUID(),
      root: randomUUID(),
      head: randomUUID(),
      rootB: randomUUID(),
      submitted: randomUUID(),
      collecting: randomUUID(),
    };
    const ROOT_EXPIRES = '2031-03-01 10:00:00.123456+00';
    const HEAD_EXPIRES = '2031-03-05 10:00:00.654321+00';
    const credit = (creditId: string, root: string, expires: string, supersedes: string | null): string =>
      `INSERT INTO commerce.credit_ledger (id, applicant_id, credit_type, status, amount_eur_cents, root_id, supersedes_id, reason_code, season_code, expires_at)
         VALUES ('${creditId}', '${id.obligation}', 'PROMO_CREDIT', 'AVAILABLE', 1000, '${root}', ${lit(supersedes)}, 'REFERRAL_EARNED', 'S2030', '${expires}')`;
    const application = (appId: string, status: string): string =>
      `INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status, priced_profile_version, priced_at)
         VALUES ('${appId}', '${appId}', '${appId}', '${appId}', 'p', '${appId}', 'S2030', '${status}', 1, now())`;
    const rows = [
      `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status) VALUES ('${id.obligation}', 'it:${id.obligation}', 'SEND_RECEIPT', '${randomUUID()}', 'IT', 'PENDING')`,
      credit(id.root, id.root, ROOT_EXPIRES, null),
      credit(id.head, id.root, HEAD_EXPIRES, id.root),
      credit(id.rootB, id.rootB, ROOT_EXPIRES, null),
      application(id.submitted, 'SUBMITTED'),
      application(id.collecting, 'COLLECTING_DOCS'),
    ].join(';');

    interface Row {
      readonly kind: TimerKind;
      readonly key: string;
      readonly target: string;
      readonly payload?: string;
      readonly runAt?: string;
      readonly preset?: 'claimed_at' | 'fired_at' | 'cancelled_at';
    }
    /** Answers the stored `run_at` in UTC. */
    const insert = (r: Row): string =>
      `INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, payload_json, run_at${r.preset === undefined ? '' : `, ${r.preset}`})
         VALUES (gen_random_uuid(), '${r.kind}', '${r.key}', '${r.target}', '${r.payload ?? '{}'}', ${r.runAt ?? `'2030-01-01T00:00:00Z'`}${r.preset === undefined ? '' : ', now()'})
         RETURNING to_char(run_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS v`;
    const AS_GIVEN = '2030-01-01 00:00:00.000000+00';

    const drive: Row = { kind: 'COMMERCE_DRIVE', key: `drive:${id.obligation}`, target: id.obligation };
    const byRoot: Row = { kind: 'CREDIT_EXPIRY', key: `credit-expiry:${id.root}`, target: id.root };
    const byHead: Row = { ...byRoot, key: `credit-expiry:${id.head}` };
    const portal: Row = {
      kind: 'PORTAL_CHECK_7D',
      key: `portal-check:${id.submitted}:1`,
      target: id.submitted,
      payload: '{"n":1}',
    };
    const ghost = randomUUID();
    const forbidden: Readonly<Record<string, Row>> = {
      'a drive without an obligation': { ...drive, key: `drive:${ghost}`, target: ghost },
      'a drive under the key of another': { ...drive, key: `drive:${ghost}` },
      'a drive with a payload': { ...drive, payload: '{"attempts":9}' },
      'a drive that already fired': { ...drive, preset: 'fired_at' },
      'an expiry of a root that does not exist': { ...byRoot, key: `credit-expiry:${ghost}`, target: ghost },
      'an expiry under the key of another root': { ...byRoot, key: `credit-expiry:${id.rootB}` },
      'an expiry whose target is a head': { ...byHead, target: id.head },
      'an expiry with a payload': { ...byRoot, payload: '{"n":1}' },
      'an expiry that already fired': { ...byRoot, preset: 'fired_at' },
      'an expiry that is already cancelled': { ...byRoot, preset: 'cancelled_at' },
      'an expiry that is already claimed': { ...byRoot, preset: 'claimed_at' },
      'a portal check of an application that was not submitted': {
        ...portal,
        key: `portal-check:${id.collecting}:1`,
        target: id.collecting,
      },
      'the second portal check': { ...portal, key: `portal-check:${id.submitted}:2`, payload: '{"n":2}' },
      'a portal check with another payload': { ...portal, payload: '{"n":4}' },
      'a portal check that is due already': { ...portal, runAt: 'now()' },
    };
    const NO_INSERT_FENCE = 'DROP TRIGGER trg_due_timer_ops_guard ON apps.due_timer';
    /** The fence with `find` taken out of its source. */
    const without = (find: string, put: string): string =>
      `DO $ctl$ DECLARE d text := pg_get_functiondef('apps.guard_due_timer_ops_insert()'::regprocedure); BEGIN
         IF position(${lit(find)} IN d) = 0 THEN RAISE EXCEPTION 'the control found nothing to remove'; END IF;
         EXECUTE replace(d, ${lit(find)}, ${lit(put)}); END $ctl$`;

    it('T2, T3: every other kind and every row that is not the honest one is 42501; app_core stores the same row unchanged; FAILING CONTROL: so does the login with the insert fence dropped', async () => {
      const armed: readonly TimerKind[] = ['COMMERCE_DRIVE', 'CREDIT_EXPIRY', 'PORTAL_CHECK_7D'];
      const others = TIMER_KINDS.filter((k) => !armed.includes(k)).map((kind): [string, Row] => [
        kind,
        { kind, key: `it:${kind}`, target: id.submitted },
      ]);
      expect(others).toHaveLength(TIMER_KINDS.length - armed.length);
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        for (const [what, row] of [...others, ...Object.entries(forbidden)]) {
          const statement = insert(row);
          expect(await as(s, 'ops_api_server', statement, { rows }), what).toBe(REFUSED_INSERT);
          const free = [
            await as(s, 'app_core', statement, { rows }),
            await as(s, 'ops_api_server', statement, { rows, setup: NO_INSERT_FENCE }),
          ];
          for (const got of free)
            if (row.runAt === undefined) expect(got, what).toBe(AS_GIVEN);
            else expect(got, what).toMatch(/^\d{4}-/);
        }
      });
      await expect(
        sql.raw(insert({ kind: 'VAULT_PURGE_DUE', key: `it:${ghost}`, target: ghost })).execute(opsDb),
      ).rejects.toThrow('DUE_TIMER_ROW_FORBIDDEN');
    });

    it('T2b: the honest rows are stored, and an expiry always with the expiry of the credit its key names, to the microsecond, whatever run_at the login sent; app_core keeps what it sent', async () => {
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        const ops = (row: Row, setup?: string): Promise<string> =>
          as(s, 'ops_api_server', insert(row), { rows, ...(setup === undefined ? {} : { setup }) });
        expect(await ops(drive)).toBe(AS_GIVEN);
        expect(await ops(portal)).toBe(AS_GIVEN);
        for (const runAt of ['now()', `'2030-01-01T00:00:00Z'`, `'2090-01-01T00:00:00Z'`]) {
          expect(await ops({ ...byRoot, runAt }), runAt).toBe(ROOT_EXPIRES);
          expect(await ops({ ...byHead, runAt }), runAt).toBe(HEAD_EXPIRES);
        }
        expect(await as(s, 'app_core', insert(byRoot), { rows })).toBe(AS_GIVEN);
        // FAILING CONTROLS: each part of the rule is what lets the honest row in, or pins it
        const headKey = 'OR EXISTS (SELECT 1 FROM commerce.credit_head h WHERE h.id = k.id)';
        expect(await ops(byHead, without(headKey, ''))).toBe(REFUSED_INSERT);
        expect(await ops(byRoot, without(headKey, ''))).toBe(ROOT_EXPIRES);
        expect(await ops(byRoot, without(`WHEN 'CREDIT_EXPIRY'`, `WHEN 'NO_SUCH_KIND'`))).toBe(
          REFUSED_INSERT,
        );
        expect(await ops(byRoot, without('NEW.run_at := v_expires;', ''))).toBe(AS_GIVEN);
      });
    });

    it('T4: the login ends only the timers of an application and a drive, once, and moves only a drive; DELETE is not granted; app_core and the login with the update fence dropped (FAILING CONTROL) may', async () => {
      const waiting = (kind: TimerKind, state = ''): string =>
        `INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, run_at${state === '' ? '' : `, ${state}`})
           VALUES ('${ghost}', '${kind}', 'it:${ghost}', '${ghost}', '2030-01-01T00:00:00Z'${state === '' ? '' : ', now()'})`;
      const set = (assignment: string): string =>
        `UPDATE apps.due_timer SET ${assignment} WHERE id = '${ghost}' RETURNING kind AS v`;
      const may = (kind: TimerKind, column: string): boolean =>
        column === 'cancelled_at' ? OF_AN_APPLICATION.includes(kind) : kind === 'COMMERCE_DRIVE';
      const setup = 'DROP TRIGGER trg_due_timer_ops_update_guard ON apps.due_timer';
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        const check = async (
          kind: TimerKind,
          assignment: string,
          given: string,
          allowed: boolean,
        ): Promise<void> => {
          const what = `${kind}: ${assignment}`;
          const got = await as(s, 'ops_api_server', set(assignment), { rows: given });
          expect(got, what).toBe(allowed ? kind : REFUSED_UPDATE);
          if (allowed) return;
          expect(await as(s, 'app_core', set(assignment), { rows: given }), what).toBe(kind);
          expect(await as(s, 'ops_api_server', set(assignment), { rows: given, setup }), what).toBe(kind);
        };
        for (const kind of TIMER_KINDS) {
          for (const column of ['cancelled_at', 'fired_at', 'run_at'])
            await check(kind, `${column} = now()`, waiting(kind), may(kind, column));
          for (const column of ['cancelled_at', 'fired_at'])
            for (const again of ['NULL', `now() + interval '1 day'`])
              await check(kind, `${column} = ${again}`, waiting(kind, column), false);
        }
        expect(
          await as(s, 'ops_api_server', `DELETE FROM apps.due_timer WHERE id = '${ghost}'`, {
            rows: waiting('COMMERCE_DRIVE'),
          }),
        ).toBe('42501 permission denied for table due_timer');
      });
    });
  });

  it('ops.session_is_ops_api() reads the login: true for the ops-api, false for the core, the migrator and an operator', async () => {
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const says = async (login: string): Promise<boolean | undefined> => {
        await s.query('BEGIN');
        try {
          await s.query(
            `GRANT EXECUTE ON FUNCTION ops.session_is_ops_api() TO PUBLIC; GRANT USAGE ON SCHEMA ops TO PUBLIC; SET LOCAL SESSION AUTHORIZATION ${login}`,
          );
          return (await s.query<{ v: boolean }>('SELECT ops.session_is_ops_api() AS v'))[0]?.v;
        } finally {
          await s.query('ROLLBACK');
        }
      };
      expect(await says('ops_api_server')).toBe(true);
      expect(await says('app_core')).toBe(false);
      expect(await says('ops_local')).toBe(false);
      expect((await s.query<{ v: boolean }>('SELECT ops.session_is_ops_api() AS v'))[0]?.v).toBe(false);
    });
  });
});

describe('[ENG-T8 P13b condition] compliance.applicant_vat_evidence_link stays for the erasure of old rows, and app_core has lost it', () => {
  it('the erasure of an account redacts an order-less evidence row that only the link names; FAILING CONTROL: without the link it keeps the address', async () => {
    const applicant = randomUUID();
    const evidence = randomUUID();
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const redactedWith = async (link: boolean): Promise<string | undefined> => {
        await s.query('BEGIN');
        try {
          await s.query(
            `SET LOCAL session_replication_role = replica;
             ${applicantRowOf(applicant)}; UPDATE identity.applicant SET deletion_requested_at = now() WHERE id = '${applicant}';
             INSERT INTO compliance.non_eu_vat_evidence (id, attempt_id, declared_residency, outcome, client_ip, field_digests_json, prev_record_sha256, record_sha256)
               VALUES ('${evidence}', gen_random_uuid(), 'AZ', 'ACCEPTED', '203.0.113.9', '{}', '${HEX}', '${HEX}');
             ${link ? `INSERT INTO compliance.applicant_vat_evidence_link (applicant_id, evidence_id) VALUES ('${applicant}', '${evidence}');` : ''}
             SET LOCAL session_replication_role = origin;
             SET LOCAL SESSION AUTHORIZATION app_core;
             SELECT compliance.redact_for_account_delete('${applicant}');
             RESET SESSION AUTHORIZATION`,
          );
          return (
            await s.query<{ v: string }>(
              `SELECT coalesce(client_ip, 'REDACTED') AS v FROM compliance.non_eu_vat_evidence WHERE id = '${evidence}'`,
            )
          )[0]?.v;
        } finally {
          await s.query('ROLLBACK');
        }
      };
      expect(await redactedWith(true)).toBe('REDACTED');
      expect(await redactedWith(false)).toBe('203.0.113.9');
      expect(await as(s, 'app_core', 'SELECT 1 FROM compliance.applicant_vat_evidence_link')).toContain(
        'permission denied',
      );
      expect(
        await as(
          s,
          'app_core',
          `INSERT INTO compliance.applicant_vat_evidence_link (applicant_id, evidence_id) VALUES ('${applicant}', '${evidence}')`,
        ),
      ).toContain('permission denied');
    });
  });
});
