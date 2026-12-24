import { randomUUID } from 'node:crypto';
import { withSuperuserSessions } from '@prometheus/db/testing';
import { describe, expect, it } from 'vitest';
import { as, functionBefore } from './support/session-as.js';

/**
 * [ENG-T8 gate R5: R5-H1, R5-M2][migration 0042] What the ops-api's login may insert into `commerce.settlement_obligation` and write on `apps.checklist_item` is what its own routes write. The
 * CLOSE_ORDER half is in `t8-p13-minor-correction.it.ts`, beside the real correction; the honest rows over the real routes are there, in `t6-mc3-p3-settle-sibling.it.ts` (mails) and in
 * `t6-refund-approval.it.ts` (refunds).
 */
const lit = (v: string | boolean | null): string =>
  v === null ? 'NULL' : typeof v === 'boolean' ? String(v) : `'${v.replaceAll("'", "''")}'`;
const insertInto = (table: string, row: Readonly<Record<string, string | boolean | null>>): string =>
  `INSERT INTO ${table} (id, ${Object.keys(row).join(', ')}) VALUES (gen_random_uuid(), ${Object.values(row).map(lit).join(', ')})`;

describe('[ENG-T8][R5-H1] trg_so_ops_insert_guard: the mails and the refunds of the ops-api login', () => {
  const REFUSED = '42501 OBLIGATION_ROW_FORBIDDEN';
  const old = functionBefore('2026122400042', 'commerce.guard_so_ops_insert');
  const source = randomUUID();
  const order = randomUUID();
  const rows = `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, reason_code, status)
    VALUES ('${source}', 'it:${source}', 'DISPUTE', '${order}', 'pi_it_source', 'IT', 'PENDING')`;

  for (const [reason, prefix] of [
    ['FAILED_REFUND', 'mail:failed-refund:'],
    ['MANUAL_PAYOUT', 'mail:manual:'],
  ] as const) {
    const good = {
      dedupe_key: `${prefix}${source}`,
      kind: 'SEND_RECEIPT',
      order_id: order as string | null,
      order_item_id: null as string | null,
      payment_intent_id: 'pi_it_source' as string | null,
      amount_eur_cents: null as string | null,
      reason_code: reason,
      status: 'PENDING',
    };
    const insert = (over: Partial<typeof good> = {}): string =>
      insertInto('commerce.settlement_obligation', { ...good, ...over });
    const forbidden: Readonly<Record<string, Partial<typeof good>>> = {
      'the key of a close': { dedupe_key: `close:${order}` },
      'the key of a refund mail': { dedupe_key: `mail:refund:${source}` },
      'the key of the other mail': {
        dedupe_key: `${reason === 'FAILED_REFUND' ? 'mail:manual:' : 'mail:failed-refund:'}${source}`,
      },
      'an obligation that does not exist': { dedupe_key: `${prefix}${randomUUID()}` },
      'another order': { order_id: randomUUID() },
      'no order': { order_id: null },
      'another PaymentIntent': { payment_intent_id: 'pi_it_other' },
      'an amount': { amount_eur_cents: '100' },
      'an order item': { order_item_id: randomUUID() },
      'already sent': { status: 'SUCCEEDED' },
    };

    it(`SEND_RECEIPT/${reason}: only the mail about an existing obligation, under its own key and PENDING; FAILING CONTROL: the guard of 0040 lets each of the others past`, async () => {
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        // the fences run; the foreign key of the order this file did not make is what the honest row then meets
        const past = /^(ACCEPTED|23503 )/;
        expect(await as(s, 'ops_api_server', insert(), { rows })).toMatch(past);
        for (const [what, over] of Object.entries(forbidden)) {
          expect(await as(s, 'ops_api_server', insert(over), { rows }), what).toBe(REFUSED);
          expect(await as(s, 'ops_api_server', insert(over), { rows, setup: old }), what).toMatch(past);
          expect(await as(s, 'app_core', insert(over), { rows }), what).toMatch(past);
        }
      });
    });
  }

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
        as(s, 'ops_api_server', statement, { rows, ...(setup === undefined ? {} : { setup }) });
      const next = '42501 REFUND_REQUIRES_PENDING_APPROVAL';
      expect(await ops(refund(`refund:ops:${request}`, request, 'AWAITING_APPROVAL'))).toBe(next);
      for (const statement of [
        refund(`close:${order}`, request, 'AWAITING_APPROVAL'),
        refund(`refund:ops:${randomUUID()}`, request, 'AWAITING_APPROVAL'),
        refund(`refund:ops:${request}`, null, 'AWAITING_APPROVAL'),
        refund(`refund:ops:${request}`, request, 'PENDING'),
      ]) {
        expect(await ops(statement)).toBe(REFUSED);
        expect(await ops(statement, old)).toBe(next);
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

  it('is_mandatory only goes from false to true; app_core and the login without the fence (FAILING CONTROL) may lower it', async () => {
    const set = (id: string, value: boolean): string =>
      `UPDATE apps.checklist_item SET is_mandatory = ${String(value)} WHERE id = '${id}' RETURNING is_mandatory::text AS v`;
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const rows = corrected;
      expect(await as(s, 'ops_api_server', set(ids.optional, true), { rows })).toBe('true');
      const lower = set(ids.mandatory, false);
      expect(await as(s, 'ops_api_server', lower, { rows })).toBe('42501 CHECKLIST_MANDATORY_ONLY_ADDED');
      expect(await as(s, 'ops_api_server', lower, { rows, setup: control })).toBe('false');
      expect(await as(s, 'app_core', lower, { rows })).toBe('false');
    });
  });
});
