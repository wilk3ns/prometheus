import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { withSuperuserSessions, type SuperuserSession } from '@prometheus/db/testing';
import { pgErrorCode } from '@prometheus/db';
import { payloadSha256, sha256Hex } from '@prometheus/kernel';
import { openOpsApiIt, type OpsApiIt, type TestAdmin } from './support/ops-api-it.js';

/**
 * [ENG-T8 P13b, reviewer R3 M-2][ARCHITECT-R3-STEPUP-RULING][migration 0041] What an admin signed is what the database does: every definer and trigger that consumes a step-up recomputes the hash of the
 * payload from its own arguments or from the stored row. The table below names every one of them, and is compared with the catalog, so a new one cannot be forgotten.
 *
 * Each BOUND consumer runs once with the payload that was signed (it gets past the binding, whatever the business rules answer next) and once per key of the payload with only that key signed differently
 * (refused by the binding). One superuser transaction, rolled back: the challenge rows are inserted as already consumed in it, which is all these functions look at. The consumption itself, with the
 * core's verification, is `t8-p13b-step-up.it.ts`.
 */
type Payload = Record<string, unknown>;

interface Case {
  /** `regprocedure` of the function. */
  readonly fn: string;
  readonly action: string;
  readonly payload: Payload;
  /** Rows the function reads (no triggers, no foreign keys). */
  readonly rows?: string;
  readonly call: (sha: string) => string;
  /** The refusal of a payload that is not what was signed. */
  readonly refusal: string;
}

const lit = (v: string): string => `'${v.replaceAll("'", "''")}'`;
const REASON = 'a reason of twenty characters, "quoted" and нерусский';
const HEX = 'ab'.repeat(32);

const applicantRow = (id: string): string =>
  `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac) VALUES ('${id}', '${id}@it.example.eu', '${sha256Hex(id)}', '${sha256Hex(`a${id}`)}')`;
const documentRow = (id: string, owner: string): string =>
  `INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, size_bytes, mime, sha256, purge_after)
     VALUES ('${id}', '${owner}', gen_random_uuid(), 'TRANSCRIPT', 100, 'application/pdf', '${HEX}', date_trunc('second', now() + interval '700 days'))`;

/** The buyer of a sibling override: what the database knows about the order the admin signed. */
const BUYER = { card: 'ab'.repeat(32), season: 'S2031', passport: 'cd'.repeat(32) };
const buyerRows = (order: string, buyer: string, signal = true): string =>
  `INSERT INTO commerce."order" (id, order_ref, applicant_id, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents,
       gross_eur_cents, net_eur_cents, payment_window_expires_at, price_set_id)
     VALUES ('${order}', 'PRM-2031-' || upper(substr(md5('${order}'), 1, 10)), '${buyer}', '${BUYER.season}', 'OPTION_C_VAT_INCLUSIVE', '{}', '${HEX}', 'PAID', 'AZ', 'POST_STS_INCLUSIVE', 100, 100, 100, now(), gen_random_uuid())${
       signal
         ? `; INSERT INTO commerce.fraud_identity_signal (applicant_id, email_canonical_hmac, card_fingerprint_hmac, icao_mrz_hmac) VALUES ('${buyer}', '${HEX}', '${BUYER.card}', '${BUYER.passport}')`
         : ''
     }`;
const overrideInsert = (adminId: string, sha: string, order: string, row = BUYER): string =>
  `INSERT INTO ops.sibling_card_override (id, stripe_card_fingerprint_hmac, admission_season, distinct_passport_hmac, order_id, admin_user_id, reason, step_up_challenge_sha256)
     VALUES (gen_random_uuid(), '${row.card}', '${row.season}', '${row.passport}', '${order}', '${adminId}', ${lit(REASON)}, '${sha}')`;

/** Consumers of a step-up that do NOT rebuild the payload themselves, and why that is safe. Each reason is tested below; the two fences of 0044 in `t8-ops-write-surface.it.ts`. */
const EXCEPTIONS: Readonly<Record<string, string>> = {
  'apps.api_mark_snapshots_minor(uuid,character,uuid)':
    'acts only on an applicant whose minor_reack_required_at is this transaction: only the payload-bound correction sets it',
  'apps.api_minor_slot_group(uuid,character,uuid,uuid,text,jsonb)': 'the same mark',
  'commerce.api_revoke_links_of_orders(uuid,character,uuid[])': 'the same mark',
  'apps.guard_curator_request_ops()':
    'adds a transaction to a request that carries its own proof: the wiki-curator verifies the stored assertion against the stored payload',
  'commerce.api_release_held_credit(uuid,character,uuid,uuid)':
    'needs the override row of the same order, admin, challenge and transaction, and that row is payload-bound',
  'ops.guard_audit_ops_insert()':
    'a record, not an action: it names a challenge this transaction consumed, and what was signed is the retained assertion',
};

/** The parts every consumer is made of, and the challenge plane itself. */
const INFRASTRUCTURE = [
  'commerce.campaign_assert_step_up(uuid,character,text,character)', // compares a hash its four callers compute from the stored row
  'commerce.refund_approve_core(uuid,uuid,character,text,text)', // the same, for its two callers
  'ops.assert_step_up_bound(uuid,character,text,text)',
  'ops.assert_step_up_in_tx(uuid,character,text)',
  'ops.consume_webauthn_challenge(character,text,uuid,bytea,bigint,bytea,bytea,bytea)',
  'ops.guard_step_up_submission()',
];

describe('[ENG-T8 P13b][M-2] every consumer of a step-up is bound to the payload that was signed', () => {
  let ops: OpsApiIt;
  let admin: TestAdmin;

  beforeAll(async () => {
    ops = await openOpsApiIt({ withoutCore: true });
    admin = await ops.admin('SUPER_ADMIN');
  });
  afterAll(async () => {
    await ops?.close();
  });

  const cases = (): Case[] => {
    const me = lit(admin.id);
    const id = randomUUID();
    const other = randomUUID();
    const order = randomUUID();
    const starts = '2031-05-01T10:00:00.000Z';
    const ends = '2031-05-08T10:00:00.000Z';
    const refund = (category: 'OPS_MANUAL' | 'PAYMENT_INTEGRITY', creator: string, group: string): string =>
      `INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents, created_by_admin_id)
         VALUES (${lit(id)}, ${lit(group)}, '${category}', ${lit(order)}, 1500, ${creator});
       INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, amount_eur_cents, reason_code, status, refund_approval_request_id)
         VALUES (${lit(other)}, ${lit(`it:${other}`)}, 'PARTIAL_REFUND', ${lit(order)}, 1500, 'GOODWILL_DELAY', 'AWAITING_APPROVAL', ${lit(id)})`;
    const priceSet = (status: string): string =>
      `INSERT INTO commerce.price_set (id, catalog, t1_eur_cents, t2_eur_cents, t3_eur_cents, effective_from, status, source, reason_code, proposed_by_admin_id, payload_sha256)
         VALUES (${lit(id)}, 'BETA_PRE_VAT', 3000, 6000, 9000, '${starts}', '${status}', 'BACKOFFICE', 'IT_BINDING', ${me}, '${HEX}')`;
    const campaign = (status: string, from = starts): string =>
      `DELETE FROM commerce.price_campaign WHERE status IN ('SCHEDULED', 'ENDED'); INSERT INTO commerce.price_campaign (id, code, label_key, catalog, pct, starts_at, ends_at, seat_cap, status, source, reason_code, proposed_by_admin_id, payload_sha256)
         VALUES (${lit(id)}, 'IT_BINDING', 'campaign.sale', 'BETA_PRE_VAT', 10, '${from}', '${ends}', 50, '${status}', 'BACKOFFICE', 'IT_BINDING', ${me}, '${HEX}')`;
    const resolve = (action: string, payee: boolean, resolution: string | null): Case => ({
      fn: 'commerce.api_resolve_obligation(uuid,character,uuid,text,timestamp with time zone,integer,text,text,text,text,boolean)',
      action: 'SETTLEMENT_RESOLVE',
      payload: {
        action,
        external_ref: resolution === null ? null : 'wise:42',
        note_code: resolution === null ? 'CLAIM_FOR_WIRE_EXECUTION' : 'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
        obligation_id: id,
        payee_verified_same_as_payer: payee,
        resolution,
        ticket_ref: resolution === null ? null : 'OPS-1',
      },
      call: (sha) =>
        resolution === null
          ? `SELECT commerce.api_resolve_obligation(${me}, '${sha}', ${lit(id)}, '${action}', now(), 0, NULL, NULL, 'CLAIM_FOR_WIRE_EXECUTION', NULL, ${payee})`
          : `SELECT commerce.api_resolve_obligation(${me}, '${sha}', ${lit(id)}, '${action}', now(), 0, '${resolution}', 'wise:42', 'BANK_TRANSFER_CONFIRMED_BY_FINANCE', 'OPS-1', ${payee})`,
      refusal: 'STEP_UP_PAYLOAD_MISMATCH',
    });
    const mint = (bounty: number | undefined): Case => ({
      fn: 'commerce.api_mint_promo(uuid,character,text,text,text,bigint,text)',
      action: 'PROMO_MINT',
      payload: {
        beneficiary_ref: 'partner:it',
        code: 'ITBINDING',
        kind: 'IELTS_PARTNER',
        ...(bounty === undefined ? {} : { partner_bounty_cents: bounty }),
        reason: REASON,
      },
      call: (sha) =>
        `SELECT commerce.api_mint_promo(${me}, '${sha}', 'ITBINDING', 'IELTS_PARTNER', 'partner:it', ${bounty ?? 'NULL'}, ${lit(REASON)})`,
      refusal: 'STEP_UP_PAYLOAD_MISMATCH',
    });
    const correction = (ack: string | null): Case => ({
      fn: 'identity.api_correct_applicant_profile(uuid,character,uuid,date,character,character,text,character,text)',
      action: 'PROFILE_CORRECTION',
      payload: {
        applicant_id: id,
        citizenship_country: 'AZ',
        dob: '2009-03-01',
        minor_notice_ack_at: ack,
        minor_notice_copy_sha256: ack === null ? null : HEX,
        reason: REASON,
        residence_country: 'EE',
      },
      call: (sha) =>
        `SELECT identity.api_correct_applicant_profile(${me}, '${sha}', ${lit(id)}, '2009-03-01', 'AZ', 'EE', ${ack === null ? 'NULL, NULL' : `${lit(ack)}, '${HEX}'`}, ${lit(REASON)})`,
      refusal: 'STEP_UP_PAYLOAD_MISMATCH',
    });
    const grant = (kind: 'APPLICANT_PII' | 'DOCUMENT'): Case => ({
      fn: 'ops.guard_break_glass_grant()',
      action: `BREAK_GLASS_${kind}`,
      payload: { [kind === 'DOCUMENT' ? 'document_id' : 'applicant_id']: id, reason: REASON },
      ...(kind === 'DOCUMENT' ? { rows: documentRow(id, other) } : {}),
      call: (sha) =>
        `INSERT INTO ops.break_glass_grant (id, admin_user_id, target_kind, applicant_id, document_id, reason, step_up_challenge_sha256, expires_at)
           VALUES (gen_random_uuid(), ${me}, '${kind}', ${lit(kind === 'DOCUMENT' ? other : id)}, ${kind === 'DOCUMENT' ? lit(id) : 'NULL'}, ${lit(REASON)}, '${sha}', now() + interval '5 minutes')`,
      refusal: 'STEP_UP_PAYLOAD_MISMATCH',
    });
    const flag = (key: string, action: string): Case => ({
      fn: 'ops.guard_feature_flag_step_up()',
      action,
      payload: { enabled: true, flag_key: key, reason: REASON },
      rows: `INSERT INTO ops.system_feature_flag (flag_key) VALUES (${lit(key)}) ON CONFLICT DO NOTHING`,
      call: () =>
        `UPDATE ops.system_feature_flag SET enabled = true, source = 'ADMIN', reason = ${lit(REASON)}, updated_by_admin_id = ${me}, updated_at = now() WHERE flag_key = ${lit(key)}`,
      refusal: 'FLAG_STEP_UP_MISSING',
    });
    const byId = (fn: string, action: string, rows: string, refusal: string): Case => ({
      fn: `${fn}(uuid,character,uuid)`,
      action,
      payload: { id },
      rows,
      call: (sha) => `SELECT ${fn}(${me}, '${sha}', ${lit(id)})`,
      refusal,
    });
    return [
      {
        fn: 'commerce.api_enqueue_mail(uuid,character,uuid,text)',
        action: 'OPS_MAIL_RESEND',
        payload: { source_obligation_id: id, template: 'receipt' },
        call: (sha) => `SELECT * FROM commerce.api_enqueue_mail(${me}, '${sha}', ${lit(id)}, 'receipt')`,
        refusal: 'STEP_UP_PAYLOAD_MISMATCH',
      },
      {
        // the row fence: it reads the source and the template from the row itself
        fn: 'commerce.guard_so_ops_insert()',
        action: 'OPS_MAIL_RESEND',
        payload: { source_obligation_id: id, template: 'manual' },
        rows: `${buyerRows(order, other)}; INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, amount_eur_cents, reason_code, status, refund_approval_request_id, released_at)
          VALUES (${lit(id)}, ${lit(`it:${id}`)}, 'PARTIAL_REFUND', ${lit(order)}, 1500, 'GOODWILL_DELAY', 'MANUAL_PAYOUT_REQUIRED', gen_random_uuid(), now())`,
        call: () =>
          `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status)
             VALUES (gen_random_uuid(), ${lit(`mail:manual:${id}`)}, 'SEND_RECEIPT', ${lit(order)}, 'MANUAL_PAYOUT', 'PENDING')`,
        refusal: 'OBLIGATION_ROW_FORBIDDEN',
      },
      {
        fn: 'msg.api_set_takeover(uuid,character,uuid,uuid,boolean,text,text)',
        action: 'HUMAN_TAKEOVER',
        payload: { active: true, applicant_id: id, reason: REASON, reason_code: 'STUDENT_REQUEST' },
        rows: applicantRow(id),
        call: (sha) =>
          `SELECT msg.api_set_takeover(${me}, '${sha}', ${lit(other)}, ${lit(id)}, true, 'STUDENT_REQUEST', ${lit(REASON)})`,
        refusal: 'STEP_UP_PAYLOAD_MISMATCH',
      },
      mint(undefined),
      mint(700),
      resolve('CLAIM', false, null),
      resolve('CLAIM', true, null),
      resolve('SETTLE', true, 'PAID_MANUALLY'),
      {
        fn: 'commerce.api_retry_obligation_now(uuid,character,uuid,text)',
        action: 'SETTLEMENT_RESOLVE',
        payload: {
          action: 'RETRY_NOW',
          external_ref: null,
          note_code: 'RETRY_AFTER_CAUSE_FIXED',
          obligation_id: id,
          payee_verified_same_as_payer: false,
          resolution: null,
          ticket_ref: 'OPS-7',
        },
        call: (sha) => `SELECT commerce.api_retry_obligation_now(${me}, '${sha}', ${lit(id)}, 'OPS-7')`,
        refusal: 'RETRY_NOW_PAYLOAD_MISMATCH',
      },
      {
        fn: 'commerce.approve_refund_request(uuid,uuid,character)',
        action: 'REFUND_APPROVE',
        payload: { amount_eur_cents: 1500, group_key: 'pi:pi_it', request_id: id },
        rows: refund('PAYMENT_INTEGRITY', 'NULL', 'pi:pi_it'),
        call: (sha) => `SELECT * FROM commerce.approve_refund_request(${lit(id)}, ${me}, '${sha}')`,
        refusal: 'REFUND_APPROVAL_STEP_UP_MISSING',
      },
      {
        fn: 'commerce.api_self_approve_manual_refund(uuid,uuid,character,text)',
        action: 'MANUAL_REFUND_REQUEST',
        payload: {
          amount_eur_cents: 1500,
          order_id: order,
          reason_code: 'GOODWILL_DELAY',
          request_id: id,
        },
        rows: refund('OPS_MANUAL', me, `ops:${id}`),
        call: (sha) =>
          `SELECT * FROM commerce.api_self_approve_manual_refund(${lit(id)}, ${me}, '${sha}', 'GOODWILL_DELAY')`,
        refusal: 'REFUND_APPROVAL_STEP_UP_MISSING',
      },
      {
        ...byId(
          'commerce.price_set_approve',
          'PRICE_SET_APPROVE',
          priceSet('PROPOSED'),
          'PRICE_SET_STEP_UP_MISSING',
        ),
        payload: {
          effective_from: starts,
          id,
          t1_eur_cents: 3000,
          t2_eur_cents: 6000,
          t3_eur_cents: 9000,
        },
      },
      byId(
        'commerce.price_set_cancel',
        'PRICE_SET_CANCEL',
        priceSet('SCHEDULED'),
        'PRICE_SET_STEP_UP_MISSING',
      ),
      {
        ...byId(
          'commerce.campaign_approve',
          'CAMPAIGN_APPROVE',
          campaign('PROPOSED'),
          'CAMPAIGN_STEP_UP_MISSING',
        ),
        payload: { code: 'IT_BINDING', ends_at: ends, id, percent: 10, seat_cap: 50, starts_at: starts },
      },
      byId('commerce.campaign_reject', 'CAMPAIGN_REJECT', campaign('PROPOSED'), 'CAMPAIGN_STEP_UP_MISSING'),
      byId('commerce.campaign_cancel', 'CAMPAIGN_CANCEL', campaign('SCHEDULED'), 'CAMPAIGN_STEP_UP_MISSING'),
      byId(
        'commerce.campaign_end',
        'CAMPAIGN_END',
        campaign('SCHEDULED', '2026-01-01T00:00:00Z'),
        'CAMPAIGN_STEP_UP_MISSING',
      ),
      {
        fn: 'compliance.api_redact_order_pii(uuid,character,uuid,text)',
        action: 'ORDER_PII_REDACT',
        payload: { order_id: id, reason: REASON },
        call: (sha) => `SELECT compliance.api_redact_order_pii(${me}, '${sha}', ${lit(id)}, ${lit(REASON)})`,
        refusal: 'STEP_UP_PAYLOAD_MISMATCH',
      },
      {
        fn: 'econ.clear_breaker(text,text,uuid,character)',
        action: 'BREAKER_CLEAR',
        payload: { breaker_id: 'CB-04', reason: REASON },
        call: (sha) => `SELECT econ.clear_breaker('CB-04', ${lit(REASON)}, ${me}, '${sha}')`,
        refusal: 'BREAKER_CLEAR_PAYLOAD_UNBOUND',
      },
      {
        fn: 'fb.fn_redact_comment(uuid,uuid,character,text)',
        action: 'FEEDBACK_COMMENT_REDACT',
        payload: { event_id: id, reason: REASON },
        call: (sha) => `SELECT fb.fn_redact_comment(${lit(id)}, ${me}, '${sha}', ${lit(REASON)})`,
        refusal: 'STEP_UP_PAYLOAD_MISMATCH',
      },
      correction(null),
      correction('2026-12-24T09:00:00.120Z'),
      {
        fn: 'ops.api_set_role_permission(uuid,character,text,text[],bigint,text)',
        action: 'ROLE_PERMISSION_SET',
        payload: {
          capability: 'IT_NO_SUCH_CAPABILITY',
          expected_version: 1,
          reason: REASON,
          roles: ['OPS_MANAGER', 'SUPER_ADMIN'],
        },
        call: (sha) =>
          `SELECT * FROM ops.api_set_role_permission(${me}, '${sha}', 'IT_NO_SUCH_CAPABILITY', ARRAY['OPS_MANAGER','SUPER_ADMIN'], 1, ${lit(REASON)})`,
        refusal: 'ROLE_PERMISSION_PAYLOAD_UNBOUND',
      },
      {
        fn: 'ops.api_reset_role_permissions(uuid,character,bigint,text)',
        action: 'ROLE_PERMISSIONS_RESET',
        payload: { expected_epoch: 0, reason: REASON },
        call: (sha) => `SELECT * FROM ops.api_reset_role_permissions(${me}, '${sha}', 0, ${lit(REASON)})`,
        refusal: 'ROLE_PERMISSION_PAYLOAD_UNBOUND',
      },
      grant('APPLICANT_PII'),
      grant('DOCUMENT'),
      flag('it.binding', 'FLAG_SET'),
      flag('crawler.paused', 'CRAWLER_PAUSE_SET'),
      {
        fn: 'ops.guard_sibling_card_override()',
        action: 'SIBLING_CARD_OVERRIDE',
        payload: { order_id: id, reason: REASON },
        rows: buyerRows(id, other),
        call: (sha) => overrideInsert(admin.id, sha, id),
        refusal: 'STEP_UP_PAYLOAD_MISMATCH',
      },
      {
        fn: 'vault.api_override_document(uuid,character,uuid,text,text)',
        action: 'DOC_OVERRIDE',
        payload: { decision: 'APPROVE', document_id: id, reason: REASON },
        call: (sha) =>
          `SELECT vault.api_override_document(${me}, '${sha}', ${lit(id)}, 'APPROVE', ${lit(REASON)})`,
        refusal: 'OVERRIDE_PAYLOAD_MISMATCH',
      },
    ];
  };

  /** Runs one consumer as the ops-api's login (some fences ask who the session is, not which role it has assumed) after a step-up for `signed`; the server's SQLSTATE and message, or 'ACCEPTED'. The whole transaction is rolled back. */
  async function attempt(
    s: SuperuserSession,
    c: Pick<Case, 'action' | 'rows' | 'call'>,
    signed: Payload,
  ): Promise<string> {
    const sha = sha256Hex(randomBytes(32));
    await s.query('BEGIN');
    try {
      await s.query(
        `SET LOCAL session_replication_role = replica;
         INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
           VALUES ('${sha}', '${admin.id}', 'STEP_UP', '${c.action}', '${payloadSha256(signed)}', now() + interval '60 seconds', now());
         ${c.rows ?? 'SELECT 1'};
         SET LOCAL session_replication_role = origin;
         SELECT pg_advisory_xact_lock(7401, 1);
         SET LOCAL SESSION AUTHORIZATION ops_api_server`,
      );
      try {
        await s.query(c.call(sha));
        return 'ACCEPTED';
      } catch (error) {
        return `${pgErrorCode(error) ?? 'NO_SQLSTATE'} ${error instanceof Error ? error.message : String(error)}`;
      }
    } finally {
      await s.query('ROLLBACK');
    }
  }

  /** A different value of the same shape. */
  const other = (value: unknown): unknown => {
    if (typeof value === 'number') return value + 1;
    if (typeof value === 'boolean') return !value;
    if (typeof value === 'string') return `${value}x`;
    if (Array.isArray(value)) return value.slice(1);
    if (value === null) return 'x';
    throw new Error('a payload value this table does not know how to change');
  };

  it('the signed payload gets past the binding, and one differing key does not, for every key of every consumer', async () => {
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const problems: string[] = [];
      let refused = 0;
      for (const c of cases()) {
        const same = await attempt(s, c, c.payload);
        // past the binding: accepted, or refused by a business rule or a foreign key that is read AFTER it. Any other answer is a broken row of this table
        if (same !== 'ACCEPTED' && !/^\w{5} [A-Z][A-Z0-9_]+(:|$)|violates foreign key constraint/.test(same))
          problems.push(`${c.fn}: the signed payload failed with "${same}"`);
        if (same.includes(c.refusal)) problems.push(`${c.fn}: refused its own signed payload`);
        for (const key of Object.keys(c.payload)) {
          const got = await attempt(s, c, { ...c.payload, [key]: other(c.payload[key]) });
          if (got.includes(c.refusal)) refused += 1;
          else problems.push(`${c.fn}: signed another ${key} and got "${got}"`);
        }
        if (!(await attempt(s, c, { ...c.payload, extra: 1 })).includes(c.refusal))
          problems.push(`${c.fn}: accepted a payload with a key it does not know`);
      }
      expect(problems).toEqual([]);
      expect(refused).toBe(cases().reduce((n, c) => n + Object.keys(c.payload).length, 0));
    });
  });

  /** Every function that reads a step-up: it names the challenge table or a helper, or takes a challenge as an argument. */
  const CONSUMERS_SQL = `
    SELECT p.oid::regprocedure::text AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname !~ '^(pg_|information_schema|dbos)'
       AND (p.prosrc ~ '(assert_step_up|admin_webauthn_challenge|refund_approve_core)' OR array_to_string(p.proargnames, ',') ~ 'challenge')`;

  const unclassified = (found: readonly string[]): { missing: string[]; stale: string[] } => {
    const known = new Set([...cases().map((c) => c.fn), ...Object.keys(EXCEPTIONS), ...INFRASTRUCTURE]);
    return {
      missing: found.filter((fn) => !known.has(fn)).sort(),
      stale: [...known].filter((fn) => !found.includes(fn)).sort(),
    };
  };

  it('TOTALITY: the catalog holds no consumer that is neither bound here nor a listed exception; FAILING CONTROL: a new one is reported by name', async () => {
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const scan = async (): Promise<string[]> =>
        (await s.query<{ fn: string }>(CONSUMERS_SQL)).map((r) => r.fn);
      expect(unclassified(await scan())).toEqual({ missing: [], stale: [] });
      await s.query('BEGIN');
      try {
        await s.query(
          `CREATE FUNCTION commerce.api_it_forgotten(p_admin uuid, p_challenge_sha character) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
             BEGIN PERFORM ops.assert_step_up_in_tx(p_admin, p_challenge_sha, 'PROMO_MINT'); END $$`,
        );
        expect(unclassified(await scan()).missing).toEqual(['commerce.api_it_forgotten(uuid,character)']);
      } finally {
        await s.query('ROLLBACK');
      }
    });
  });

  it('FAILING CONTROL: a consumer whose binding is taken out accepts what was never signed, and this table sees it', async () => {
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const c = cases().find((x) => x.fn.startsWith('commerce.api_mint_promo'));
      if (c === undefined) throw new Error('no case');
      const unbind = `CREATE OR REPLACE FUNCTION ops.assert_step_up_bound(p_admin_id uuid, p_challenge_sha character, p_action text, p_payload text) RETURNS text
        LANGUAGE sql SET search_path TO 'pg_catalog', 'pg_temp' AS $$ SELECT ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, p_action) $$`;
      expect(await attempt(s, c, { signed: 'something else' })).toContain(c.refusal);
      expect(await attempt(s, { ...c, rows: unbind }, { signed: 'something else' })).toBe('ACCEPTED');
    });
  });

  it('FAILING CONTROL: the three writes that only a trigger guards are accepted unsigned once that trigger is disabled', async () => {
    const triggers: Readonly<Record<string, string>> = {
      'ops.guard_break_glass_grant()': 'ops.break_glass_grant DISABLE TRIGGER trg_break_glass_guard',
      'ops.guard_feature_flag_step_up()': 'ops.system_feature_flag DISABLE TRIGGER trg_feature_flag_step_up',
      'ops.guard_sibling_card_override()':
        'ops.sibling_card_override DISABLE TRIGGER trg_sibling_override_step_up',
    };
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      for (const [fn, off] of Object.entries(triggers)) {
        const guarded = cases().filter((c) => c.fn === fn);
        expect(guarded.length, fn).toBeGreaterThan(0);
        for (const c of guarded) {
          const forged = { signed: 'something else' };
          expect(await attempt(s, c, forged), fn).toContain(c.refusal);
          const rows = `${c.rows ?? 'SELECT 1'}; ALTER TABLE ${off}`;
          expect(await attempt(s, { ...c, rows }, forged), fn).not.toContain(c.refusal);
        }
      }
    });
  });

  describe('[ARCHITECT-P13b-FLAGS-RULING 3] what the signature does not carry must be what the database knows about the signed order or document', () => {
    /** `c` with the refusal `code` taken out of the trigger function (FAILING CONTROL). */
    const without = (rows: string, fn: string, code: string): string =>
      `${rows}; DO $ctl$ DECLARE d text := pg_get_functiondef('${fn}'::regprocedure); BEGIN
         IF position('RAISE EXCEPTION ''${code}'' USING ERRCODE = ''42501''' IN d) = 0 THEN RAISE EXCEPTION 'the control found nothing to remove'; END IF;
         EXECUTE replace(d, 'RAISE EXCEPTION ''${code}'' USING ERRCODE = ''42501''', 'NULL'); END $ctl$`;

    it('a sibling override with another card, season or passport than the buyer of the signed order, or for a buyer without a signal, is 42501; the honest row is accepted; FAILING CONTROL: accepted without the check', async () => {
      const code = 'SIBLING_OVERRIDE_NOT_THE_BUYERS';
      const action = 'SIBLING_CARD_OVERRIDE';
      const order = randomUUID();
      const payload = { order_id: order, reason: REASON };
      const rows = buyerRows(order, randomUUID());
      const call = (row: typeof BUYER) => (sha: string) => overrideInsert(admin.id, sha, order, row);
      const wrong: readonly [string, string, typeof BUYER][] = [
        ['another card', rows, { ...BUYER, card: 'ef'.repeat(32) }],
        ['another season', rows, { ...BUYER, season: 'S2032' }],
        ['another passport', rows, { ...BUYER, passport: 'ef'.repeat(32) }],
        ['no signal of the buyer', buyerRows(order, randomUUID(), false), BUYER],
      ];
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        expect(await attempt(s, { action, rows, call: call(BUYER) }, payload)).toBe('ACCEPTED');
        for (const [what, given, row] of wrong) {
          expect(await attempt(s, { action, rows: given, call: call(row) }, payload), what).toBe(
            `42501 ${code}`,
          );
          const off = without(given, 'ops.guard_sibling_card_override()', code);
          expect(await attempt(s, { action, rows: off, call: call(row) }, payload), what).toBe('ACCEPTED');
        }
      });
    });

    it('a document grant recorded against another student than the owner of the signed document, or for a document that does not exist, is 42501; the honest row is accepted; FAILING CONTROL: accepted without the check', async () => {
      const code = 'BREAK_GLASS_NOT_THE_OWNER';
      const action = 'BREAK_GLASS_DOCUMENT';
      const document = randomUUID();
      const owner = randomUUID();
      const stranger = randomUUID();
      const payload = { document_id: document, reason: REASON };
      const people = `${applicantRow(owner)}; ${applicantRow(stranger)}`;
      const rows = `${people}; ${documentRow(document, owner)}`;
      const call = (applicant: string) => (sha: string) =>
        `INSERT INTO ops.break_glass_grant (id, admin_user_id, target_kind, applicant_id, document_id, reason, step_up_challenge_sha256, expires_at)
           VALUES (gen_random_uuid(), ${lit(admin.id)}, 'DOCUMENT', '${applicant}', '${document}', ${lit(REASON)}, '${sha}', now() + interval '5 minutes')`;
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        expect(await attempt(s, { action, rows, call: call(owner) }, payload)).toBe('ACCEPTED');
        for (const [what, given, applicant] of [
          ['another student', rows, stranger],
          ['no such document', people, owner],
        ] as const)
          expect(await attempt(s, { action, rows: given, call: call(applicant) }, payload), what).toBe(
            `42501 ${code}`,
          );
        const off = without(rows, 'ops.guard_break_glass_grant()', code);
        expect(await attempt(s, { action, rows: off, call: call(stranger) }, payload)).toBe('ACCEPTED');
      });
    });
  });

  describe('the listed exceptions, each called with a valid step-up of its action and without the bound act it depends on', () => {
    const me = (): string => lit(admin.id);
    it.each([
      [
        'apps.api_mark_snapshots_minor',
        'PROFILE_CORRECTION',
        (sha: string) => `SELECT * FROM apps.api_mark_snapshots_minor(${me()}, '${sha}', '${randomUUID()}')`,
        'SNAPSHOT_NOT_OF_THIS_CORRECTION',
      ],
      [
        'apps.api_minor_slot_group',
        'PROFILE_CORRECTION',
        (sha: string) =>
          `SELECT * FROM apps.api_minor_slot_group(${me()}, '${sha}', '${randomUUID()}', '${randomUUID()}', 'IT', '{}')`,
        'SLOT_GROUP_NOT_OF_THIS_CORRECTION',
      ],
      [
        'commerce.api_revoke_links_of_orders',
        'PROFILE_CORRECTION',
        (sha: string) =>
          `SELECT commerce.api_revoke_links_of_orders(${me()}, '${sha}', ARRAY['${randomUUID()}']::uuid[])`,
        'LINK_REVOKE_NOT_OF_THIS_CORRECTION',
      ],
    ])('%s is refused outside its correction', async (_fn, action, call, refusal) => {
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        expect(await attempt(s, { action, call }, { reason: REASON })).toContain(refusal);
      });
    });

    it('commerce.api_release_held_credit is refused without the override row of this challenge, and the row itself is payload-bound (the table above)', async () => {
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        const head = randomUUID();
        const order = randomUUID();
        const rows = `INSERT INTO commerce.credit_ledger (id, applicant_id, credit_type, status, amount_eur_cents, root_id, reason_code, order_id, season_code, expires_at)
          VALUES ('${head}', '${randomUUID()}', 'PROMO_CREDIT', 'HELD_SIBLING_REVIEW', 1000, '${head}', 'REFERRAL_EARNED', '${order}', '2031', now() + interval '1 year')`;
        const call = (sha: string): string =>
          `SELECT commerce.api_release_held_credit(${me()}, '${sha}', '${head}', '${randomUUID()}')`;
        expect(
          await attempt(
            s,
            { action: 'SIBLING_CARD_OVERRIDE', rows, call },
            { order_id: order, reason: REASON },
          ),
        ).toContain('SIBLING_OVERRIDE_NOT_RECORDED');
      });
    });
  });
});
