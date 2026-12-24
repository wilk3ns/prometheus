import { randomUUID } from 'node:crypto';
import { withSuperuserSessions } from '@prometheus/db/testing';
import { payloadSha256, sha256Hex } from '@prometheus/kernel';
import { describe, expect, it } from 'vitest';
import { OPS_KEY_PREFIX } from '../src/modules/msg/index.js';
import { as, functionBefore } from './support/session-as.js';

/**
 * [ENG-T8 gate R5: R5-H1, R5-M1, R5-M2, C2-H1, C2-L1][migrations 0042, 0043] What the ops-api's login may insert into `commerce.settlement_obligation`, and write on `apps.checklist_item` and
 * `msg.conversation_*`, is what its own routes write. The CLOSE_ORDER half is in `t8-p13-minor-correction.it.ts`, beside the real correction; the honest rows over the real routes are there, in
 * `t6-mc3-p3-money.it.ts` (mail resend), `t6-mc3-p3-settle-sibling.it.ts` (the mail of a SETTLE), `t6-refund-approval.it.ts` (refunds) and `t6-mc1-ops-api.it.ts` (takeover).
 */
const lit = (v: string | boolean | null): string =>
  v === null ? 'NULL' : typeof v === 'boolean' ? String(v) : `'${v.replaceAll("'", "''")}'`;
const insertInto = (table: string, row: Readonly<Record<string, string | boolean | null>>): string =>
  `INSERT INTO ${table} (id, ${Object.keys(row).join(', ')}) VALUES (gen_random_uuid(), ${Object.values(row).map(lit).join(', ')})`;

/** The consumed step-up of an active admin, as `ops.consume_webauthn_challenge` leaves it: in this transaction unless `over` says otherwise. */
const ADMIN = randomUUID();
const adminRow = (status = 'ACTIVE'): string =>
  `INSERT INTO ops.admin_user (id, email, display_name, role, status) VALUES ('${ADMIN}', '${ADMIN}@it.example.eu', 'IT', 'SUPER_ADMIN', '${status}')`;
const consumed = (
  action: string,
  payload: Record<string, unknown>,
  over: { consumedAt?: string; sha?: string } = {},
): string =>
  `INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
     VALUES ('${over.sha ?? sha256Hex(randomUUID())}', '${ADMIN}', 'STEP_UP', '${action}', '${payloadSha256(payload)}', now() + interval '60 seconds', ${over.consumedAt ?? 'now()'})`;

describe('[ENG-T8][R5-H1][C2-H1] trg_so_ops_insert_guard: the mails and the refunds of the ops-api login', () => {
  const REFUSED = '42501 OBLIGATION_ROW_FORBIDDEN';
  const before42 = functionBefore('2026122400042', 'commerce.guard_so_ops_insert');
  const before43 = functionBefore('2026122400043', 'commerce.guard_so_ops_insert');
  const source = randomUUID();
  const order = randomUUID();
  const PI = 'pi_it_source';
  const orderRow = (status: string, pi = PI): string =>
    `INSERT INTO commerce."order" (id, order_ref, applicant_id, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents,
         gross_eur_cents, net_eur_cents, payment_window_expires_at, price_set_id, provider_payment_intent_id)
       VALUES ('${order}', 'PRM-2031-' || upper(substr(md5('${order}'), 1, 10)), gen_random_uuid(), 'S2031', 'OPTION_C_VAT_INCLUSIVE', '{}', repeat('a', 64), '${status}', 'AZ', 'POST_STS_INCLUSIVE',
         100, 100, 100, now(), gen_random_uuid(), '${pi}')`;
  const sourceRow = (kind: string, status: string): string =>
    `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, reason_code, status, amount_eur_cents, refund_approval_request_id, released_at)
       VALUES ('${source}', 'it:${source}', '${kind}', '${order}', '${PI}', 'IT', '${status}', ${kind === 'PARTIAL_REFUND' ? '100' : 'NULL'}, ${kind.endsWith('_REFUND') ? 'gen_random_uuid(), now()' : 'NULL, NULL'})`;
  const audit = (action: 'CLAIM' | 'SETTLE', at = 'now()', obligation = source): string =>
    `INSERT INTO commerce.settlement_resolution_audit (obligation_id, action, operator_id, resolution, external_ref, note_code, payee_verified_same_as_payer, created_at)
       VALUES ('${obligation}', '${action}', '${ADMIN}', ${action === 'SETTLE' ? "'PAID_MANUALLY', 'wise:123456789', 'BANK_TRANSFER_CONFIRMED_BY_FINANCE', true" : "NULL, NULL, 'CLAIM_FOR_WIRE_EXECUTION', false"}, ${at})`;

  type Template = 'failed-refund' | 'manual';
  const signed = (template: Template, id = source, over: { consumedAt?: string } = {}): string =>
    consumed('OPS_MAIL_RESEND', { source_obligation_id: id, template }, over);
  const mail = {
    'failed-refund': {
      reason: 'FAILED_REFUND',
      truth: [orderRow('FAILED'), sourceRow('FULL_REFUND', 'SUCCEEDED')],
    },
    manual: {
      reason: 'MANUAL_PAYOUT',
      truth: [orderRow('PAID'), sourceRow('PARTIAL_REFUND', 'MANUAL_PAYOUT_REQUIRED')],
    },
  } as const;
  const all = (...rows: readonly string[]): string => rows.join(';');
  // the fences run; a constraint trigger or a foreign key is what the honest row may then meet, never a 42501
  const past = /^(ACCEPTED|23503 )/;

  for (const template of ['failed-refund', 'manual'] as const) {
    const { reason, truth } = mail[template];
    const otherTemplate: Template = template === 'manual' ? 'failed-refund' : 'manual';
    const good = {
      dedupe_key: `mail:${template}:${source}`,
      kind: 'SEND_RECEIPT',
      order_id: order as string | null,
      order_item_id: null as string | null,
      payment_intent_id: PI as string | null,
      amount_eur_cents: null as string | null,
      reason_code: reason as string,
      status: 'PENDING',
    };
    const insert = (over: Partial<typeof good> = {}): string =>
      insertInto('commerce.settlement_obligation', { ...good, ...over });
    const honest = all(adminRow(), ...truth, signed(template));

    it(`SEND_RECEIPT/${reason}: the row is the mail about one existing refund, under its own key and PENDING; FAILING CONTROL: the guard of 0040 lets each of the others past`, async () => {
      const forbidden: Readonly<Record<string, Partial<typeof good>>> = {
        'the key of a close': { dedupe_key: `close:${order}` },
        'the key of a refund mail': { dedupe_key: `mail:refund:${source}` },
        'the key of the other mail': { dedupe_key: `mail:${otherTemplate}:${source}` },
        'a key that goes on': { dedupe_key: `${good.dedupe_key}:2` },
        'a key that is no id': { dedupe_key: `mail:${template}:x` },
        'the id in capitals': { dedupe_key: `mail:${template}:${source.toUpperCase()}` },
        'an obligation that does not exist': { dedupe_key: `mail:${template}:${randomUUID()}` },
        'another order': { order_id: randomUUID() },
        'no order': { order_id: null },
        'another PaymentIntent': { payment_intent_id: 'pi_it_other' },
        'no PaymentIntent': { payment_intent_id: null },
        'an amount': { amount_eur_cents: '100' },
        'an order item': { order_item_id: randomUUID() },
        'already sent': { status: 'SUCCEEDED' },
      };
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        expect(await as(s, 'ops_api_server', insert(), { rows: honest })).toMatch(past);
        for (const [what, over] of Object.entries(forbidden)) {
          expect(await as(s, 'ops_api_server', insert(over), { rows: honest }), what).toBe(REFUSED);
          expect(
            await as(s, 'ops_api_server', insert(over), { rows: honest, setup: before42 }),
            what,
          ).toMatch(past);
          expect(await as(s, 'app_core', insert(over), { rows: honest }), what).toMatch(past);
        }
      });
    });

    it(`[C2-H1] SEND_RECEIPT/${reason}: refused without the step-up for exactly this mail in this transaction, and whenever it would not be true of its source; FAILING CONTROL: the guard of 0042 accepts every one`, async () => {
      const second = randomUUID();
      const evidence: Readonly<Record<string, string>> = {
        '(a) no step-up at all': all(adminRow(), ...truth),
        '(e) a step-up for another source': all(adminRow(), ...truth, signed(template, second)),
        '(e) a step-up for the other template': all(adminRow(), ...truth, signed(otherTemplate)),
        'a step-up for another action': all(
          adminRow(),
          ...truth,
          consumed('SETTLEMENT_RESOLVE', { source_obligation_id: source, template }),
        ),
        'a step-up spent by an earlier transaction': all(
          adminRow(),
          ...truth,
          signed(template, source, { consumedAt: `now() - interval '1 second'` }),
        ),
        'a step-up nobody has spent': all(
          adminRow(),
          ...truth,
          signed(template, source, { consumedAt: 'NULL' }),
        ),
        'the step-up of a suspended admin': all(adminRow('SUSPENDED'), ...truth, signed(template)),
        '(f) a claim of the source': all(adminRow(), ...truth, audit('CLAIM')),
      };
      const untrue: Readonly<Record<string, readonly [string, string]>> = {
        '(b) about a payment': [orderRow('FAILED'), sourceRow('ORDER_PAID', 'SUCCEEDED')],
        '(b) about a dispute': [orderRow('FAILED'), sourceRow('DISPUTE', 'SUCCEEDED')],
        '(c) about a mail': [orderRow('FAILED'), sourceRow('SEND_RECEIPT', 'SUCCEEDED')],
        '(d) about a refund that is still pending': [orderRow('FAILED'), sourceRow('FULL_REFUND', 'PENDING')],
        ...(template === 'manual'
          ? {
              'a refund that went through': [orderRow('PAID'), sourceRow('PARTIAL_REFUND', 'SUCCEEDED')],
              'a dispute that needs a person': [
                orderRow('PAID'),
                sourceRow('DISPUTE', 'MANUAL_PAYOUT_REQUIRED'),
              ],
            }
          : {
              'a refund of an order that did not fail': [
                orderRow('PAID'),
                sourceRow('FULL_REFUND', 'SUCCEEDED'),
              ],
              'a refund that needs a person': [
                orderRow('FAILED'),
                sourceRow('FULL_REFUND', 'MANUAL_PAYOUT_REQUIRED'),
              ],
              'a part of the money': [orderRow('FAILED'), sourceRow('PARTIAL_REFUND', 'SUCCEEDED')],
              'the refund of a foreign PaymentIntent': [
                orderRow('FAILED', 'pi_it_of_the_order'),
                sourceRow('FULL_REFUND', 'SUCCEEDED'),
              ],
            }),
      };
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        for (const [what, rows] of [
          ...Object.entries(evidence),
          ...Object.entries(untrue).map(([what, facts]) => [
            what,
            all(adminRow(), ...facts, signed(template), audit('SETTLE')),
          ]),
        ] as [string, string][]) {
          expect(await as(s, 'ops_api_server', insert(), { rows }), what).toBe(REFUSED);
          expect(await as(s, 'ops_api_server', insert(), { rows, setup: before43 }), what).toMatch(past);
          expect(await as(s, 'app_core', insert(), { rows }), what).toMatch(past);
        }
      });
    });

    it(`SEND_RECEIPT/${reason}: the audit row of a SETTLE of the source, written by this transaction, ${template === 'manual' ? 'is no evidence for this mail' : 'is evidence too; one of an earlier transaction, or of another obligation, is not'}`, async () => {
      const settled = (row: string): string => all(adminRow(), ...truth, row);
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        const now = await as(s, 'ops_api_server', insert(), { rows: settled(audit('SETTLE')) });
        if (template === 'manual') expect(now).toBe(REFUSED);
        else expect(now).toMatch(past);
        for (const row of [
          audit('SETTLE', `now() - interval '1 second'`),
          audit('SETTLE', 'now()', randomUUID()),
        ])
          expect(await as(s, 'ops_api_server', insert(), { rows: settled(row) })).toBe(REFUSED);
      });
    });
  }

  it('a refund that needs a person may be the whole amount too', async () => {
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const statement = insertInto('commerce.settlement_obligation', {
        dedupe_key: `mail:manual:${source}`,
        kind: 'SEND_RECEIPT',
        order_id: order,
        payment_intent_id: PI,
        reason_code: 'MANUAL_PAYOUT',
        status: 'PENDING',
      });
      const rows = all(
        adminRow(),
        orderRow('FAILED'),
        sourceRow('FULL_REFUND', 'MANUAL_PAYOUT_REQUIRED'),
        signed('manual'),
      );
      expect(await as(s, 'ops_api_server', statement, { rows })).toMatch(past);
    });
  });

  it('PARTIAL_REFUND: a refund under the key of a close, or with no request, is refused before its request is looked at; the honest key meets the request check; FAILING CONTROL: so does the squatted key under the guard of 0040', async () => {
    const request = randomUUID();
    const refund = (dedupe_key: string, refund_approval_request_id: string | null, status: string): string =>
      insertInto('commerce.settlement_obligation', {
        dedupe_key,
        kind: 'PARTIAL_REFUND',
        order_id: order,
        payment_intent_id: 'pi_it_source',
        amount_eur_cents: '100',
        reason_code: 'OPS_MANUAL',
        status,
        refund_approval_request_id,
      });
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const ops = (statement: string, setup?: string) =>
        as(s, 'ops_api_server', statement, setup === undefined ? {} : { setup });
      const next = '42501 REFUND_REQUIRES_PENDING_APPROVAL';
      expect(await ops(refund(`refund:ops:${request}`, request, 'AWAITING_APPROVAL'))).toBe(next);
      for (const statement of [
        refund(`close:${order}`, request, 'AWAITING_APPROVAL'),
        refund(`refund:ops:${randomUUID()}`, request, 'AWAITING_APPROVAL'),
        refund(`refund:ops:${request}`, null, 'AWAITING_APPROVAL'),
        refund(`refund:ops:${request}`, request, 'PENDING'),
      ]) {
        expect(await ops(statement)).toBe(REFUSED);
        expect(await ops(statement, before42)).toBe(next);
      }
    });
  });
});

describe('[ENG-T8][R5-M2] trg_checklist_item_ops_guard: apps.checklist_item', () => {
  const FORBIDDEN = '42501 CHECKLIST_ITEM_FORBIDDEN';
  const ids = {
    student: randomUUID(),
    app: randomUUID(),
    blueprint: randomUUID(),
    group: randomUUID(),
    optional: randomUUID(),
    mandatory: randomUUID(),
  };
  const payload = JSON.stringify({
    documents: [
      { requirement_code: 'PASSPORT_SCAN', is_mandatory: true, mandatory_if: null },
      { requirement_code: 'BIRTH_CERTIFICATE', is_mandatory: true, mandatory_if: 'is_minor' },
      { requirement_code: 'CV', is_mandatory: false, mandatory_if: null },
    ],
    minor_consents: [{ code: 'PARENTAL_CONSENT_PL', phase: 'SUBMISSION' }],
  });
  const rowsAt = (reack: string): string => `
    INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac, minor_reack_required_at)
      VALUES ('${ids.student}', '${ids.student}@it.example.eu', repeat('a', 32) || replace('${ids.student}', '-', ''), repeat('b', 32) || replace('${ids.student}', '-', ''), ${reack});
    INSERT INTO apps.compiled_blueprint (id, composite_key, program_season_spec_id, origin_equivalency_rule_id, wiki_versions_json, wiki_versions_hash, payload_json, compiler_version)
      VALUES ('${ids.blueprint}', 'r5-${ids.blueprint}', '${randomUUID()}', '${randomUUID()}', '{}', repeat('a', 64), '${payload}', 7);
    INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, compiled_blueprint_id, status, priced_profile_version, priced_at)
      VALUES ('${ids.app}', '${ids.student}', '${ids.app}', '${ids.app}', 'p', '${ids.app}', 'S2030', '${ids.blueprint}', 'COLLECTING_DOCS', 1, now());
    INSERT INTO apps.slot_group (id, applicant_id, requirement_code) VALUES ('${ids.group}', '${ids.student}', 'IT_ANY');
    INSERT INTO apps.checklist_item (id, application_id, slot_group_id, requirement_code, is_mandatory)
      VALUES ('${ids.optional}', '${ids.app}', '${ids.group}', 'IT_OPTIONAL', false), ('${ids.mandatory}', '${ids.app}', '${ids.group}', 'IT_MANDATORY', true)`;
  const corrected = rowsAt('now()');
  const control = 'DROP TRIGGER trg_checklist_item_ops_guard ON apps.checklist_item';
  const insert = (requirement_code: string, is_mandatory: boolean): string =>
    insertInto('apps.checklist_item', {
      application_id: ids.app,
      slot_group_id: ids.group,
      requirement_code,
      is_mandatory,
    });

  it('an INSERT is an item the blueprint asks of a minor, for the student this transaction corrected; anything else is 42501; app_core and the login without the fence (FAILING CONTROL) store it', async () => {
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      for (const [code, mandatory] of [
        ['PASSPORT_SCAN', true],
        ['BIRTH_CERTIFICATE', true],
        ['CV', false],
        ['PARENTAL_CONSENT_PL', true],
      ] as const)
        expect(await as(s, 'ops_api_server', insert(code, mandatory), { rows: corrected }), code).toBe(
          'ACCEPTED',
        );
      const refused: ReadonlyArray<[string, string, string]> = [
        ['an item the blueprint does not ask', insert('BANK_STATEMENT', true), corrected],
        ['an optional document made mandatory', insert('CV', true), corrected],
        ['a mandatory document made optional', insert('BIRTH_CERTIFICATE', false), corrected],
        ['an optional consent form', insert('PARENTAL_CONSENT_PL', false), corrected],
        ['a student nobody corrected', insert('BIRTH_CERTIFICATE', true), rowsAt('NULL')],
        [
          'a student corrected earlier',
          insert('BIRTH_CERTIFICATE', true),
          rowsAt(`now() - interval '1 second'`),
        ],
      ];
      for (const [what, statement, rows] of refused) {
        expect(await as(s, 'ops_api_server', statement, { rows }), what).toBe(FORBIDDEN);
        expect(await as(s, 'ops_api_server', statement, { rows, setup: control }), what).toBe('ACCEPTED');
        expect(await as(s, 'app_core', statement, { rows }), what).toBe('ACCEPTED');
      }
    });
  });

  it('is_mandatory only goes from false to true, and only for the student this transaction corrected; an update that leaves it is not judged; app_core and the login without the fence (FAILING CONTROL) may do all of it', async () => {
    const set = (id: string, value: boolean): string =>
      `UPDATE apps.checklist_item SET is_mandatory = ${String(value)} WHERE id = '${id}' RETURNING is_mandatory::text AS v`;
    const raise = set(ids.optional, true);
    const lower = set(ids.mandatory, false);
    const before43 = functionBefore('2026122400043', 'apps.guard_checklist_item_ops');
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const ops = (statement: string, rows: string, setup = 'SELECT 1') =>
        as(s, 'ops_api_server', statement, { rows, setup });
      expect(await ops(raise, corrected)).toBe('true');
      expect(await ops(lower, corrected)).toBe('42501 CHECKLIST_MANDATORY_ONLY_ADDED');
      expect(await ops(lower, corrected, control)).toBe('false');
      expect(await as(s, 'app_core', lower, { rows: corrected })).toBe('false');
      // [C2-L1] one item made mandatory blocks the sign-off of any student: the guard of 0042 let the login do it
      for (const rows of [rowsAt('NULL'), rowsAt(`now() - interval '1 second'`)]) {
        expect(await ops(raise, rows)).toBe(FORBIDDEN);
        expect(await ops(raise, rows, before43)).toBe('true');
        expect(await as(s, 'app_core', raise, { rows })).toBe('true');
        expect(await ops(set(ids.optional, false), rows)).toBe('false');
        expect(await ops(set(ids.mandatory, true), rows)).toBe('true');
      }
    });
  });
});

/** What the ops-api login held on a thread before 0043. */
const THREAD_GRANTS_BEFORE_0043 = `GRANT INSERT ON msg.conversation_thread TO ops_api;
  GRANT UPDATE (human_takeover_active, takeover_admin_id, takeover_started_at, takeover_reason_code) ON msg.conversation_thread TO ops_api`;

describe('[ENG-T8][R5-M1] the takeover of a conversation', () => {
  const student = randomUUID();
  const thread = randomUUID();
  const rows = `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
      VALUES ('${student}', '${student}@it.example.eu', '${sha256Hex(student)}', '${sha256Hex(`a${student}`)}');
    INSERT INTO msg.conversation_thread (id, applicant_id) VALUES ('${thread}', '${student}')`;

  it('the login creates no thread and writes no takeover column by itself; it still locks a thread and moves last_message_at; FAILING CONTROL: with the grants of 0042 it opens a takeover', async () => {
    const DENIED = '42501 permission denied for table conversation_thread';
    const set = (assignment: string): string =>
      `UPDATE msg.conversation_thread SET ${assignment} WHERE id = '${thread}' RETURNING 'WRITTEN' AS v`;
    const refused = [
      set('human_takeover_active = true, takeover_started_at = now()'),
      set('takeover_admin_id = NULL'),
      set('takeover_started_at = NULL'),
      set(`takeover_reason_code = 'STUDENT_REQUEST'`),
      `INSERT INTO msg.conversation_thread (id, applicant_id, human_takeover_active, takeover_started_at) VALUES (gen_random_uuid(), '${randomUUID()}', true, now()) RETURNING 'WRITTEN' AS v`,
      `INSERT INTO msg.conversation_thread (id, applicant_id) VALUES (gen_random_uuid(), '${randomUUID()}') RETURNING 'WRITTEN' AS v`,
    ];
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      for (const statement of refused) {
        expect(await as(s, 'ops_api_server', statement, { rows }), statement).toBe(DENIED);
        expect(
          await as(s, 'ops_api_server', statement, { rows, setup: THREAD_GRANTS_BEFORE_0043 }),
          statement,
        ).toMatch(/^(WRITTEN$|23503 )/);
      }
      expect(await as(s, 'ops_api_server', set('last_message_at = now()'), { rows })).toBe('WRITTEN');
      expect(
        await as(
          s,
          'ops_api_server',
          `SELECT human_takeover_active::text AS v FROM msg.conversation_thread WHERE id = '${thread}' FOR UPDATE`,
          { rows },
        ),
      ).toBe('false');
    });
  });

  const takeover = (
    signedPayload: Record<string, unknown>,
    args: { reason: string; thread?: string | null; applicant?: string; active?: boolean },
  ): { statement: string; rows: string } => {
    const sha = sha256Hex(randomUUID());
    return {
      rows: `${rows}; ${adminRow()}; ${consumed('HUMAN_TAKEOVER', signedPayload, { sha })}`,
      statement: `SELECT coalesce(msg.api_set_takeover('${ADMIN}', '${sha}', ${lit(args.thread === undefined ? randomUUID() : args.thread)}, '${args.applicant ?? student}', ${String(args.active ?? true)},
        'STUDENT_REQUEST', ${lit(args.reason)})::text, 'NULL') AS v`,
    };
  };
  const payload = (reason: string, applicant_id = student): Record<string, unknown> => ({
    active: true,
    applicant_id,
    reason,
    reason_code: 'STUDENT_REQUEST',
  });

  it('the definer rebuilds the signed payload of any reason a person can type: quotes, backslashes, control characters, letters of every script', async () => {
    const reasons = [
      'plain text',
      `"quoted" and 'single' and \\ and / and </script>`,
      'line one\nline two\r\n\ttabbed',
      '\b\f\u0001\u000b\u001f\u007f\u0080',
      'Tələbə canlı insan istədi: ğ ı ö ü ç ş ə',
      'Студент попросил человека',
      'emoji \u{1F393} and \u2028 \u2029 \ufeff and e\u0301',
      '%s $1 {"active":false}',
    ];
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      for (const reason of reasons) {
        const call = takeover(payload(reason), { reason });
        expect(await as(s, 'ops_api_server', call.statement, call), JSON.stringify(reason)).toBe('false');
        const other = takeover(payload(reason), { reason: `${reason}.` });
        expect(await as(s, 'ops_api_server', other.statement, other), JSON.stringify(reason)).toBe(
          '42501 STEP_UP_PAYLOAD_MISMATCH',
        );
      }
    });
  });

  it('no thread id is TAKEOVER_ARGS_INVALID, an applicant who does not exist is NULL, and app_core may not call it', async () => {
    const reason = 'student asked for a person';
    const ghost = randomUUID();
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const noThread = takeover(payload(reason), { reason, thread: null });
      expect(await as(s, 'ops_api_server', noThread.statement, noThread)).toBe('22023 TAKEOVER_ARGS_INVALID');
      const unknown = takeover(payload(reason, ghost), { reason, applicant: ghost });
      expect(await as(s, 'ops_api_server', unknown.statement, unknown)).toBe('NULL');
      const core = takeover(payload(reason), { reason });
      expect(await as(s, 'app_core', core.statement, core)).toBe(
        '42501 permission denied for function api_set_takeover',
      );
    });
  });
});

describe('[ENG-T8][R5-M1] trg_message_ops_guard: msg.conversation_message', () => {
  const student = randomUUID();
  const thread = randomUUID();
  const rows = `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
      VALUES ('${student}', '${student}@it.example.eu', '${sha256Hex(student)}', '${sha256Hex(`a${student}`)}');
    ${adminRow()};
    INSERT INTO msg.conversation_thread (id, applicant_id, human_takeover_active, takeover_started_at) VALUES ('${thread}', '${student}', true, now())`;
  const staff = {
    thread_id: thread,
    applicant_id: student,
    channel: 'OPS_CONSOLE',
    direction: 'OUTBOUND_HUMAN',
    content_scrubbed: 'hello',
    admin_user_id: ADMIN as string | null,
    idempotency_key: `${OPS_KEY_PREFIX}${randomUUID()}`,
  };
  type Row = typeof staff & Record<string, string | boolean | null>;
  const insert = (over: Partial<Row> = {}): string =>
    `${insertInto('msg.conversation_message', { ...staff, ...over })} RETURNING (created_at = now())::text AS v`;
  const ai: Partial<Row> = {
    direction: 'OUTBOUND_AI',
    is_ai_generated: true,
    admin_user_id: null,
    channel: 'WEB',
    idempotency_key: `out:web:in:${randomUUID()}`,
  };
  const control = 'DROP TRIGGER trg_message_ops_guard ON msg.conversation_message';

  it('the login writes a staff message and nothing else; the counselor (app_core) writes its own rows; FAILING CONTROL: without the fence the login writes the words of the AI and of the student', async () => {
    const forbidden: Readonly<Record<string, Partial<Row>>> = {
      'an answer of the AI': ai,
      'an answer of the AI under a staff key': { ...ai, channel: 'OPS_CONSOLE', idempotency_key: 'ops:x' },
      'a message of the student': {
        direction: 'INBOUND',
        admin_user_id: null,
        channel: 'WEB',
        idempotency_key: `web:in:${student}:1`,
      },
      'a system row': { direction: 'SYSTEM', admin_user_id: null },
      'a staff message on the web channel': { channel: 'WEB' },
      'a staff message on Telegram': { channel: 'TELEGRAM' },
      'the key of the answer to a turn': { idempotency_key: `out:web:in:${student}:1` },
      'a provider id': { provider_msg_id: 'tg:1' },
      'a model provider': { model_provider: 'x' },
      'a model version': { model_version: 'x' },
      'a prompt version': { prompt_version: 'x' },
      'grounded sources': { grounded_sources_json: '[]' },
      'a validator verdict': { claim_validator_result: 'PASSED' },
    };
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      expect(await as(s, 'ops_api_server', insert(), { rows })).toBe('true');
      for (const [what, over] of Object.entries(forbidden)) {
        expect(await as(s, 'ops_api_server', insert(over), { rows }), what).toBe(
          '42501 MESSAGE_ROW_FORBIDDEN',
        );
        expect(await as(s, 'ops_api_server', insert(over), { rows, setup: control }), what).toBe('true');
        expect(await as(s, 'app_core', insert(over), { rows }), what).toBe('true');
      }
    });
  });

  it('the time of a staff message is the time it is written, whatever the login says; FAILING CONTROL: without the fence it is backdated', async () => {
    const backdated = insert({ created_at: '2020-01-01T00:00:00Z' });
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      expect(await as(s, 'ops_api_server', backdated, { rows })).toBe('true');
      expect(await as(s, 'ops_api_server', backdated, { rows, setup: control })).toBe('false');
    });
  });
});
