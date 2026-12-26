import { randomUUID } from 'node:crypto';
import { sql, type QueryExecutorProvider } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgErrorCode, runTx, toKysely } from '@prometheus/db';
import { adminSql } from '@prometheus/db/testing';
import { STEP_UP_ACTIONS } from '@prometheus/contracts';
import { payloadSha256 } from '@prometheus/kernel';
import { KyselyCommentModeration } from '../src/modules/fb/index.js';
import type { AdminTx } from '../src/modules/admin/index.js';
import { openOpsApiIt, type OpsApiIt, type TestAdmin } from './support/ops-api-it.js';
import { seedRefundObligations } from './support/refund-approval.js';
import { inStepUpTx, storeStepUp, type StoredStepUp } from './support/step-up-it.js';

/**
 * [T6 M-C2a][architect M-C1 C1 section 3, M-C2 C2 sections 2 and 3][guardrails: G8 WebAuthn step-up on every ops_admin capability, TC-21 residual 3,
 * B-11 an obligation awaiting approval is frozen] the migrator-owned SECURITY DEFINER wrappers of 0020/0021. Each one succeeds when the step-up
 * challenge was consumed IN THE SAME TRANSACTION for ITS action by the one consumption path (`ops.consume_webauthn_challenge`), and every control is
 * 42501: a challenge consumed in an earlier transaction, a challenge of another action, a SUSPENDED admin, an unconsumed challenge, and a direct call of
 * the underlying function from the `ops_api_server` login.
 */
describe('[T6-M-C2a] api_* wrappers assert the step-up in the transaction', () => {
  let it$: OpsApiIt;
  let admin: TestAdmin;
  const cleanup: string[] = [];

  beforeAll(async () => {
    it$ = await openOpsApiIt();
    admin = await it$.admin('SUPER_ADMIN');
  });
  afterAll(async () => {
    for (const statement of cleanup) adminSql(statement);
    await it$?.close();
  });

  const refusal = async (work: Promise<unknown>): Promise<{ code: string | undefined; message: string }> => {
    try {
      await work;
    } catch (error) {
      return { code: pgErrorCode(error), message: error instanceof Error ? error.message : '' };
    }
    throw new Error('expected the statement to be refused');
  };

  const applicant = (): string => {
    const id = randomUUID();
    adminSql(
      `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
         VALUES ('${id}', 'wr.${id.slice(0, 8)}@example.test', '${id.replaceAll('-', '')}${'e'.repeat(32)}', '${id.replaceAll('-', '')}${'f'.repeat(32)}')`,
    );
    cleanup.push(`DELETE FROM identity.applicant WHERE id = '${id}'`);
    return id;
  };

  /** A bare PAID-less order: the row an obligation or a refund request needs to point at (no applicant, nothing else reads it). */
  const order = (paymentIntentId?: string): string => {
    const id = randomUUID();
    adminSql(
      `INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction,
          az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, provider_payment_intent_id)
       VALUES ('${id}', 'PRM-2026-' || upper(substr(md5('${id}'), 1, 10)), 'S2026', 'OPTION_C_VAT_INCLUSIVE', '{}'::jsonb, repeat('a', 64),
               'PENDING_PAYMENT', 'AZ', 'POST_STS_INCLUSIVE', 10000, 10000, 10000, now() + interval '1 hour',
               ${paymentIntentId === undefined ? 'NULL' : `'${paymentIntentId}'`})`,
    );
    return id;
  };

  type ObligationKind = 'DISPUTE' | 'CANCEL_INTENT';
  type ObligationStatus = 'PENDING' | 'VENDOR_PENDING' | 'SUCCEEDED' | 'MANUAL_PAYOUT_REQUIRED';
  /** A non-refund obligation (no approval gate involved), optionally with an order. */
  const obligation = (
    over: { kind?: ObligationKind; status?: ObligationStatus; withOrder?: boolean } = {},
  ): string => {
    const id = randomUUID();
    const orderId = over.withOrder === true ? `'${order()}'` : 'NULL';
    adminSql(
      `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status)
         VALUES ('${id}', 'wr:${id}', '${over.kind ?? 'DISPUTE'}', ${orderId}, 'TEST', '${over.status ?? 'MANUAL_PAYOUT_REQUIRED'}')`,
    );
    cleanup.push(`DELETE FROM commerce.settlement_obligation WHERE dedupe_key = 'mail:manual:${id}'`);
    return id;
  };
  const piId = (): string => `pi_it_${randomUUID().replaceAll('-', '')}`;
  /** A refund leg that went through the gate (the request, the approval by the fixture's SUPER_ADMIN) and now needs a manual payout. */
  const refundNeedingPayout = (kind: 'FULL_REFUND' | 'PARTIAL_REFUND'): string =>
    seedRefundObligations(
      { category: 'PAYMENT_INTEGRITY', orderId: order(), amountCents: kind === 'FULL_REFUND' ? null : 5_000 },
      [
        {
          kind,
          paymentIntentId: piId(),
          ...(kind === 'FULL_REFUND' ? {} : { amountCents: 5_000 }),
          status: 'MANUAL_PAYOUT_REQUIRED',
        },
      ],
    ).obligationIds[0] ?? '';
  /** A refund leg still waiting for its approval (leg F = FULL_REFUND of a PAYMENT_INTEGRITY request, leg P = PARTIAL_REFUND of an OPS_MANUAL one). */
  const awaitingLeg = (leg: 'F' | 'P'): string => {
    const pi = piId();
    return (
      seedRefundObligations(
        leg === 'F'
          ? { category: 'PAYMENT_INTEGRITY', orderId: order(pi), amountCents: null }
          : { category: 'OPS_MANUAL', orderId: order(pi), amountCents: 5_000 },
        [
          {
            kind: leg === 'F' ? 'FULL_REFUND' : 'PARTIAL_REFUND',
            paymentIntentId: pi,
            ...(leg === 'F' ? {} : { amountCents: 5_000 }),
            status: 'AWAITING_APPROVAL',
          },
        ],
      ).obligationIds[0] ?? ''
    );
  };
  const rowOf = (id: string): string =>
    adminSql(`SELECT to_jsonb(s)::text FROM commerce.settlement_obligation s WHERE id = '${id}'`);
  const auditCount = (id: string): number =>
    Number(
      adminSql(`SELECT count(*) FROM commerce.settlement_resolution_audit WHERE obligation_id = '${id}'`),
    );
  const casOf = (id: string): { updatedAt: string; attempts: number } => {
    const [updatedAt = '', attempts = '0'] = adminSql(
      `SELECT updated_at::text || '|' || attempts FROM commerce.settlement_obligation WHERE id = '${id}'`,
    ).split('|');
    return { updatedAt, attempts: Number(attempts) };
  };

  interface ResolveArgs {
    readonly action: 'CLAIM' | 'ABORT_CLAIM' | 'SETTLE';
    readonly note: string | null;
    readonly resolution?: string | null;
    readonly ref?: string | null;
    readonly ticket?: string | null;
    readonly payee?: boolean | null;
    readonly cas?: { updatedAt: string; attempts: number };
  }
  const CLAIM: ResolveArgs = { action: 'CLAIM', note: 'CLAIM_FOR_WIRE_EXECUTION' };
  const ABORT: ResolveArgs = { action: 'ABORT_CLAIM', note: 'CLAIM_RELEASED_BY_OPERATOR' };
  const SETTLE_PAID: ResolveArgs = {
    action: 'SETTLE',
    note: 'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
    resolution: 'PAID_MANUALLY',
    ref: 'wise:123456',
    payee: true,
  };

  const payeeOf = (a: ResolveArgs): boolean | null => (a.payee === undefined ? false : a.payee);
  /** What an admin signs for that call (0041 rebuilds it from the arguments). */
  const signedResolution = (id: string, a: ResolveArgs): Record<string, unknown> => ({
    action: a.action,
    external_ref: a.ref ?? null,
    note_code: a.note,
    obligation_id: id,
    payee_verified_same_as_payer: payeeOf(a),
    resolution: a.resolution ?? null,
    ticket_ref: a.ticket ?? null,
  });

  /** One call of the definer in a transaction where `who` consumed a SETTLEMENT_RESOLVE step-up for exactly it (the runner's shape); the CAS is the row's own unless given. */
  const resolve = (id: string, a: ResolveArgs, who: TestAdmin = admin): Promise<void> => {
    const work = async (tx: AdminTx, stored: StoredStepUp): Promise<void> => {
      const cas = a.cas ?? casOf(id);
      await sql`SELECT commerce.api_resolve_obligation(${who.id}::uuid, ${stored.sha}::bpchar, ${id}::uuid, ${a.action}::text,
          ${cas.updatedAt}::timestamptz, ${cas.attempts}::integer, ${a.resolution ?? null}::text, ${a.ref ?? null}::text, ${a.note}::text,
          ${a.ticket ?? null}::text, ${payeeOf(a)}::boolean)`.execute(toKysely(tx.scope));
    };
    return inStepUpTx(it$, who, 'SETTLEMENT_RESOLVE', work, signedResolution(id, a));
  };

  it('identity.api_correct_applicant_profile: succeeds with a challenge consumed in the transaction (the profile moves, its version bumps); the same call with the challenge unconsumed is 42501', async () => {
    const id = applicant();
    const before = adminSql(`SELECT profile_version FROM identity.applicant WHERE id = '${id}'`);
    const signed = {
      applicant_id: id,
      dob: '1995-04-02',
      citizenship_country: 'AZ',
      residence_country: 'AZ',
      minor_notice_ack_at: null,
      minor_notice_copy_sha256: null,
      reason: 'it correction',
    };
    await inStepUpTx(
      it$,
      admin,
      'PROFILE_CORRECTION',
      async (tx, s) => {
        await sql`SELECT identity.api_correct_applicant_profile(${admin.id}::uuid, ${s.sha}::bpchar, ${id}::uuid, '1995-04-02'::date, 'AZ'::bpchar, 'AZ'::bpchar, NULL::text, NULL::bpchar, 'it correction')`.execute(
          toKysely(tx.scope),
        );
      },
      signed,
    );
    expect(
      adminSql(
        `SELECT profile_version || ':' || dob || ':' || citizenship_country FROM identity.applicant WHERE id = '${id}'`,
      ),
    ).toBe(`${Number(before) + 1}:1995-04-02:AZ`);
    const unused = await storeStepUp(it$, admin, 'PROFILE_CORRECTION');
    expect(
      (
        await refusal(
          it$.store.atomically((tx) =>
            sql`SELECT identity.api_correct_applicant_profile(${admin.id}::uuid, ${unused.sha}::bpchar, ${id}::uuid, '1990-01-01'::date, 'AZ'::bpchar, 'AZ'::bpchar, NULL::text, NULL::bpchar, 'it correction')`
              .execute(toKysely(tx.scope))
              .then(() => undefined),
          ),
        )
      ).code,
    ).toBe('42501');
  });

  it('compliance.api_redact_order_pii: succeeds in the transaction; a challenge of ANOTHER action (OPS_MAIL_RESEND) is 42501', async () => {
    const orderId = randomUUID();
    const out = await inStepUpTx(
      it$,
      admin,
      'ORDER_PII_REDACT',
      (tx, s) =>
        sql<{
          n: number;
        }>`SELECT compliance.api_redact_order_pii(${admin.id}::uuid, ${s.sha}::bpchar, ${orderId}::uuid, 'GDPR erasure request') AS n`.execute(
          toKysely(tx.scope),
        ),
      { order_id: orderId, reason: 'GDPR erasure request' },
    );
    expect(out.rows[0]?.n).toBe(0); // an order with no PII rows: the wrapper passed, the function ran
    expect(
      await refusal(
        inStepUpTx(it$, admin, 'OPS_MAIL_RESEND', (tx, s) =>
          sql`SELECT compliance.api_redact_order_pii(${admin.id}::uuid, ${s.sha}::bpchar, ${orderId}::uuid, 'GDPR erasure request')`.execute(
            toKysely(tx.scope),
          ),
        ),
      ),
    ).toMatchObject({ code: '42501', message: 'STEP_UP_NOT_CONSUMED_IN_TX' });
  });

  it('commerce.api_enqueue_mail: succeeds in the transaction and is idempotent on its key; a challenge consumed in an EARLIER transaction is 42501', async () => {
    const source = refundNeedingPayout('FULL_REFUND'); // since 0043 the mail must be true of its source
    cleanup.push(`DELETE FROM commerce.settlement_obligation WHERE dedupe_key = 'mail:manual:${source}'`);
    const mail = (sha: string, tx: { scope: Parameters<typeof toKysely>[0] }) =>
      sql<{
        inserted: boolean;
      }>`SELECT inserted FROM commerce.api_enqueue_mail(${admin.id}::uuid, ${sha}::bpchar, ${source}::uuid, 'manual')`.execute(
        toKysely(tx.scope),
      );
    let usedSha = '';
    const signed = { source_obligation_id: source, template: 'manual' };
    const first = await inStepUpTx(
      it$,
      admin,
      'OPS_MAIL_RESEND',
      (tx, s) => {
        usedSha = s.sha;
        return mail(s.sha, tx);
      },
      signed,
    );
    expect(first.rows[0]?.inserted).toBe(true);
    // the same (already consumed) challenge in a NEW transaction: refused before anything runs
    expect(await refusal(it$.store.atomically((tx) => mail(usedSha, tx)))).toMatchObject({
      code: '42501',
      message: 'STEP_UP_NOT_CONSUMED_IN_TX',
    });
    const again = await inStepUpTx(it$, admin, 'OPS_MAIL_RESEND', (tx, s) => mail(s.sha, tx), signed);
    expect(again.rows[0]?.inserted).toBe(false);
  });

  it('commerce.api_resolve_obligation: CLAIM, ABORT_CLAIM and SETTLE run through the audited function (operator_id is the admin id, never a free-text name) on a MANUAL_PAYOUT_REQUIRED FULL_REFUND; a SUSPENDED admin is 42501', async () => {
    const id = refundNeedingPayout('FULL_REFUND');
    await resolve(id, CLAIM);
    expect(adminSql(`SELECT ops_resolution FROM commerce.settlement_obligation WHERE id = '${id}'`)).toBe(
      'CLAIM_IN_PROGRESS',
    );
    await resolve(id, ABORT);
    expect(
      adminSql(
        `SELECT coalesce(ops_resolution, 'NULL') FROM commerce.settlement_obligation WHERE id = '${id}'`,
      ),
    ).toBe('NULL');
    await resolve(id, CLAIM);
    await resolve(id, { ...SETTLE_PAID, ticket: 'OPS-12' });
    expect(
      adminSql(
        `SELECT status || ':' || ops_resolution FROM commerce.settlement_obligation WHERE id = '${id}'`,
      ),
    ).toBe('SUCCEEDED:PAID_MANUALLY');
    expect(
      adminSql(
        `SELECT string_agg(action || ':' || (operator_id = '${admin.id}')::text, ',' ORDER BY created_at, id) FROM commerce.settlement_resolution_audit WHERE obligation_id = '${id}'`,
      )
        .split(',')
        .sort(),
    ).toEqual(['ABORT_CLAIM:true', 'CLAIM:true', 'CLAIM:true', 'SETTLE:true']);
    const other = obligation();
    const suspended = await it$.admin('SUPER_ADMIN');
    const stored = await storeStepUp(it$, suspended, 'SETTLEMENT_RESOLVE');
    await it$.enrollment.suspend(suspended.email, 'it suspend');
    expect(
      await refusal(
        it$.store.atomically(async (tx) => {
          // the consumption itself is refused for a suspended admin; the wrapper never runs
          const { consumeIn } = await import('./support/step-up-it.js');
          const consumed = await consumeIn(tx, suspended, stored);
          if (!consumed.consumed) throw Object.assign(new Error(consumed.refusal), { code: '42501' });
        }),
      ),
    ).toMatchObject({ code: '42501', message: 'CREDENTIAL_NOT_USABLE' });
    expect(
      adminSql(
        `SELECT coalesce(ops_resolution, 'NULL') FROM commerce.settlement_obligation WHERE id = '${other}'`,
      ),
    ).toBe('NULL');
  });

  it('fb.fn_redact_comment (TQ6): replaces ONLY the comment with the constant [REMOVED], returns false for a comment that is already gone, and refuses without the step-up', async () => {
    const owner = applicant();
    const event = randomUUID();
    adminSql(
      `INSERT INTO fb.ai_feedback_event (id, applicant_id, respondent_role, subject_type, target_id, surface_code, sentiment, comment_redacted)
         VALUES ('${event}', '${owner}', 'APPLICANT', 'COUNSELOR_REPLY', '${randomUUID()}', 'counselor.reply', 'DOWN', 'rude reply')`,
    );
    cleanup.unshift(`DELETE FROM fb.ai_feedback_event WHERE id = '${event}'`);
    const moderation = new KyselyCommentModeration();
    const redact = (sha: string, scope: Parameters<KyselyCommentModeration['redactComment']>[0]) =>
      moderation.redactComment(scope, {
        eventId: event,
        adminId: admin.id,
        challengeSha256: sha,
        reason: 'abusive wording',
      });
    const removal = (): Promise<boolean> =>
      inStepUpTx(it$, admin, 'FEEDBACK_COMMENT_REDACT', (tx, s) => redact(s.sha, tx.scope), {
        event_id: event,
        reason: 'abusive wording',
      });
    expect(await removal()).toBe(true);
    expect(
      adminSql(
        `SELECT comment_redacted || ':' || sentiment || ':' || reason_codes::text FROM fb.ai_feedback_event WHERE id = '${event}'`,
      ),
    ).toBe('[REMOVED]:DOWN:{}');
    expect(await removal()).toBe(false);
    const unused = await storeStepUp(it$, admin, 'FEEDBACK_COMMENT_REDACT');
    expect((await refusal(it$.store.atomically((tx) => redact(unused.sha, tx.scope)))).code).toBe('42501');
    // the ops-api login cannot write the column itself: only the definer can
    expect(
      (
        await refusal(
          sql`UPDATE fb.ai_feedback_event SET comment_redacted = NULL WHERE id = ${event}::uuid`.execute(
            it$.db,
          ),
        )
      ).code,
    ).toBe('42501');
  });

  it('the ops-api login cannot reach any underlying ops_admin function directly (the wrappers are its only door)', async () => {
    const id = obligation();
    for (const statement of [
      sql`SELECT identity.ops_correct_applicant_profile(${applicant()}::uuid, '1990-01-01'::date, 'AZ'::bpchar, 'AZ'::bpchar, NULL::timestamptz, NULL::bpchar)`,
      sql`SELECT compliance.redact_order_pii(${randomUUID()}::uuid, 'direct call attempt')`,
      sql`SELECT * FROM commerce.ops_enqueue_mail(${id}::uuid, 'manual')`,
      sql`SELECT ops.assert_step_up_in_tx(${admin.id}::uuid, ${'a'.repeat(64)}::bpchar, 'HUMAN_TAKEOVER')`,
    ])
      expect((await refusal(statement.execute(it$.db))).code, statement.toOperationNode().kind).toBe('42501');
    // the catalogue and the database agree on every action name the wrappers assert
    for (const action of [
      'PROFILE_CORRECTION',
      'ORDER_PII_REDACT',
      'OPS_MAIL_RESEND',
      'SETTLEMENT_RESOLVE',
      'FEEDBACK_COMMENT_REDACT',
    ])
      expect(Object.hasOwn(STEP_UP_ACTIONS, action)).toBe(true);
  });

  // ---- M-2: api_resolve_obligation is narrowed to what the CLI's domain rules allow -------------------------------------------

  describe('[reviewer M-2][architect M-C2 C2 section 2] api_resolve_obligation: preconditions, NOT NULL arguments and the CAS live in the definer', () => {
    /** Refused with `message`, no audit row written, the row's bytes unchanged. */
    const refused = async (
      id: string,
      a: ResolveArgs,
      message: string,
      who: TestAdmin = admin,
    ): Promise<void> => {
      const before = rowOf(id);
      const audits = auditCount(id);
      const out = await refusal(resolve(id, a, who));
      expect(out.message).toBe(message);
      expect(rowOf(id)).toBe(before);
      expect(auditCount(id)).toBe(audits);
    };

    it.each<[string, ObligationStatus]>([
      ['SUCCEEDED', 'SUCCEEDED'],
      ['PENDING', 'PENDING'],
      ['VENDOR_PENDING', 'VENDOR_PENDING'],
    ])('CLAIM on a %s obligation is NOT_MANUAL_PAYOUT_REQUIRED', async (_label, status) => {
      await refused(obligation({ status }), CLAIM, 'NOT_MANUAL_PAYOUT_REQUIRED');
    });

    // C2-L-4: the two NULL / shape guards of the definer that the matrix did not yet exercise
    it('CLAIM with a NULL note_code is refused: no payload anyone can sign holds one (0041; it was RESOLUTION_ARGS_INVALID)', async () => {
      await refused(obligation({}), { ...CLAIM, note: null }, 'STEP_UP_PAYLOAD_MISMATCH');
    });

    it.each(['OPS-', 'OPS-ABC', 'ops-12', 'OPS-123456789', ' OPS-1', 'OPS-1 ', 'TICKET-1'])(
      'SETTLE with a malformed ticket_ref %j is RESOLUTION_ARGS_INVALID (the shape is checked even though the ref is optional)',
      async (ticket) => {
        const id = obligation({ withOrder: true });
        await resolve(id, CLAIM);
        await refused(id, { ...SETTLE_PAID, ticket }, 'RESOLUTION_ARGS_INVALID');
      },
    );

    it('CONTROL: a well-formed ticket_ref (OPS-1, OPS-12345678) is accepted on a SETTLE', async () => {
      for (const ticket of ['OPS-1', 'OPS-12345678']) {
        const id = refundNeedingPayout('FULL_REFUND');
        await resolve(id, CLAIM);
        await resolve(id, { ...SETTLE_PAID, ticket });
        expect(
          adminSql(
            `SELECT ticket_ref FROM commerce.settlement_resolution_audit WHERE obligation_id = '${id}' AND action = 'SETTLE'`,
          ),
        ).toBe(ticket);
      }
    });

    // L-2: the wrapper checks WHO consumed the challenge and FOR WHICH action, not only that some challenge was consumed in this transaction
    it('L-2: a challenge consumed by ANOTHER admin, or for ANOTHER action, does not authorise the wrapper (42501 STEP_UP_NOT_CONSUMED_IN_TX), and the row is unchanged', async () => {
      const id = obligation({ withOrder: true });
      const before = rowOf(id);
      const audits = auditCount(id);
      const other = await it$.admin('OPS_MANAGER');
      const cas = casOf(id);
      const call = (sha: string, asAdmin: TestAdmin) =>
        sql`SELECT commerce.api_resolve_obligation(${asAdmin.id}::uuid, ${sha}::bpchar, ${id}::uuid, 'CLAIM'::text, ${cas.updatedAt}::timestamptz, ${cas.attempts}::integer,
            NULL::text, NULL::text, 'CLAIM_FOR_WIRE_EXECUTION'::text, NULL::text, NULL::boolean)`;
      // the challenge of `other` consumed in this transaction, presented for `admin`
      const wrongAdmin = await refusal(
        inStepUpTx(it$, other, 'SETTLEMENT_RESOLVE', async (tx, stored) => {
          await call(stored.sha, admin).execute(toKysely(tx.scope));
        }),
      );
      expect([wrongAdmin.code, wrongAdmin.message]).toEqual(['42501', 'STEP_UP_NOT_CONSUMED_IN_TX']);
      // a challenge for REFUND_APPROVE (consumed by `admin` himself) presented for SETTLEMENT_RESOLVE
      const wrongAction = await refusal(
        inStepUpTx(it$, admin, 'REFUND_APPROVE', async (tx, stored) => {
          await call(stored.sha, admin).execute(toKysely(tx.scope));
        }),
      );
      expect([wrongAction.code, wrongAction.message]).toEqual(['42501', 'STEP_UP_NOT_CONSUMED_IN_TX']);
      expect(rowOf(id)).toBe(before);
      expect(auditCount(id)).toBe(audits);
      // CONTROL: the right admin and the right action succeed on the same obligation
      await resolve(id, CLAIM);
      expect(auditCount(id)).toBe(audits + 1);
    });

    it('CLAIM when already claimed; ABORT when not claimed; SETTLE when not claimed', async () => {
      const id = obligation({ withOrder: true });
      await refused(id, ABORT, 'NOT_CLAIMED');
      await refused(id, SETTLE_PAID, 'NOT_CLAIMED');
      await resolve(id, CLAIM);
      await refused(id, CLAIM, 'ALREADY_CLAIMED');
    });

    it.each<[string, Partial<ResolveArgs>, string]>([
      ['resolution', { resolution: null }, 'RESOLUTION_ARGS_INVALID'],
      ['external_ref', { ref: null }, 'RESOLUTION_ARGS_INVALID'],
      ['payee_verified', { payee: null }, 'STEP_UP_PAYLOAD_MISMATCH'], // no payload anyone can sign holds a null here (0041)
    ])('SETTLE with a NULL %s is refused', async (_label, over, refusalCode) => {
      const id = obligation({ withOrder: true });
      await resolve(id, CLAIM);
      await refused(id, { ...SETTLE_PAID, ...over }, refusalCode);
    });

    it('SETTLE with a mismatched note code, a mismatched external-ref prefix, UNKNOWN_* on an obligation that has an order, PAID_MANUALLY on a CANCEL_INTENT, and payee_verified = false', async () => {
      const id = obligation({ withOrder: true });
      await resolve(id, CLAIM);
      await refused(id, { ...SETTLE_PAID, note: 'CHARGEBACK_LOSS_ACCEPTED' }, 'NOTE_CODE_MISMATCH');
      await refused(id, { ...SETTLE_PAID, ref: 'dp_123456' }, 'EXTERNAL_REF_PREFIX_MISMATCH');
      await refused(
        id,
        {
          ...SETTLE_PAID,
          resolution: 'UNKNOWN_ORDER_RETAINED',
          ref: 'pi_123456',
          note: 'DUPLICATE_OR_TEST_UNKNOWN_ORDER',
        },
        'RESOLUTION_REQUIRES_NO_ORDER',
      );
      const refund = refundNeedingPayout('FULL_REFUND');
      await resolve(refund, CLAIM);
      await refused(refund, { ...SETTLE_PAID, payee: false }, 'PAYEE_NOT_VERIFIED');
      const cancel = obligation({ kind: 'CANCEL_INTENT', withOrder: true });
      await resolve(cancel, CLAIM);
      await refused(cancel, SETTLE_PAID, 'RESOLUTION_KIND_MISMATCH');
    });

    it('a stale updated_at and stale attempts are STALE_SNAPSHOT (55000); the row is unchanged and the challenge is not spent (the transaction rolled back)', async () => {
      const id = obligation();
      const cas = casOf(id);
      await refused(id, { ...CLAIM, cas: { ...cas, updatedAt: '2000-01-01 00:00:00+00' } }, 'STALE_SNAPSHOT');
      await refused(id, { ...CLAIM, cas: { ...cas, attempts: cas.attempts + 1 } }, 'STALE_SNAPSHOT');
    });

    it('CONTROL: CLAIM then SETTLE on a MANUAL_PAYOUT_REQUIRED FULL_REFUND succeeds, and operator_id is the admin uuid', async () => {
      const id = refundNeedingPayout('FULL_REFUND');
      await resolve(id, CLAIM);
      await resolve(id, SETTLE_PAID);
      expect(
        adminSql(
          `SELECT status || ':' || ops_resolution FROM commerce.settlement_obligation WHERE id = '${id}'`,
        ),
      ).toBe('SUCCEEDED:PAID_MANUALLY');
      expect(
        adminSql(
          `SELECT string_agg(DISTINCT operator_id, ',') FROM commerce.settlement_resolution_audit WHERE obligation_id = '${id}'`,
        ),
      ).toBe(admin.id);
    });

    it('a SETTLEMENT_RESOLVE capability revoked from the admin refuses the call at the assertion (CAPABILITY_NOT_GRANTED is the definer, STEP_UP_CAPABILITY_NOT_GRANTED the consumption)', async () => {
      const ops = await it$.admin('OPS_MANAGER');
      const id = obligation();
      const stored = await storeStepUp(it$, ops, 'SETTLEMENT_RESOLVE');
      adminSql(
        `UPDATE ops.role_permission SET roles = ARRAY['SUPER_ADMIN'], version = version + 1, updated_by_admin_id = '${admin.id}' WHERE capability = 'SETTLEMENT_RESOLVE'`,
      );
      try {
        const { consumeIn } = await import('./support/step-up-it.js');
        const out = await it$.store.atomically((tx) => consumeIn(tx, ops, stored));
        expect(out).toMatchObject({ consumed: false, refusal: 'CAPABILITY_NOT_GRANTED' });
        expect(auditCount(id)).toBe(0);
      } finally {
        adminSql(
          `UPDATE ops.role_permission SET roles = default_roles, version = version + 1, updated_by_admin_id = '${admin.id}' WHERE capability = 'SETTLEMENT_RESOLVE'`,
        );
      }
    });
  });

  // ---- H-1: the definer never releases an obligation that awaits its approval ------------------------------------------------

  describe('[reviewer H-1][architect M-C2 C2 section 3][B-11] api_resolve_obligation on an AWAITING_APPROVAL leg: refused, nothing moves', () => {
    const ACTIONS: ReadonlyArray<[string, ResolveArgs]> = [
      ['CLAIM', CLAIM],
      ['ABORT_CLAIM', ABORT],
      ['SETTLE (PAID_MANUALLY, wise:123456)', SETTLE_PAID],
    ];
    const cases = (['F', 'P'] as const).flatMap((leg) =>
      ACTIONS.map(([name, args]) => [leg, name, args] as const),
    );

    it.each(cases)(
      'leg %s, %s: 42501 OBLIGATION_AWAITING_APPROVAL with the correct CAS and again with a STALE one (the gate is before the CAS); the row bytes, released_at, status and the audit count are unchanged',
      async (leg, _name, args) => {
        const id = awaitingLeg(leg);
        const before = rowOf(id);
        const audits = auditCount(id);
        for (const cas of [undefined, { updatedAt: '2000-01-01 00:00:00+00', attempts: 99 }]) {
          const out = await refusal(resolve(id, { ...args, ...(cas === undefined ? {} : { cas }) }));
          expect(out).toMatchObject({ code: '42501', message: 'OBLIGATION_AWAITING_APPROVAL' });
          expect(rowOf(id)).toBe(before);
          expect(auditCount(id)).toBe(audits);
        }
        expect(
          adminSql(
            `SELECT status || ':' || coalesce(released_at::text, 'NULL') FROM commerce.settlement_obligation WHERE id = '${id}'`,
          ),
        ).toBe('AWAITING_APPROVAL:NULL');
      },
    );

    /** Runs `work` in a transaction as the migrator and ALWAYS rolls it back (a control may rewrite a function body). */
    const inRolledBackMigratorTx = async (
      work: (trx: ReturnType<typeof toKysely>) => Promise<void>,
    ): Promise<void> => {
      const sentinel = new Error('roll back');
      try {
        await runTx(it$.provisioning, 'DEFAULT', async (trx) => {
          await sql`SET LOCAL ROLE migrator`.execute(trx);
          await work(trx);
          throw sentinel;
        });
      } catch (error) {
        if (error !== sentinel) throw error;
      }
    };
    const FN =
      'commerce.api_resolve_obligation(uuid,char,uuid,text,timestamptz,integer,text,text,text,text,boolean)';

    it('FAILING CONTROL A (guard independence): with the H1-GATE blocks stripped from the body, guard_refund_obligation alone still refuses CLAIM and SETTLE with REFUND_AWAITING_FROZEN; ABORT_CLAIM succeeds and moves ONLY updated_at (a body-only effect: no status, released_at or ops_resolution change, no money)', async () => {
      const id = awaitingLeg('F');
      const beforeText = rowOf(id);
      const before = JSON.parse(beforeText) as Record<string, unknown>;
      await inRolledBackMigratorTx(async (trx) => {
        const def =
          (await sql<{ d: string }>`SELECT pg_get_functiondef(${FN}::regprocedure) AS d`.execute(trx)).rows[0]
            ?.d ?? '';
        const stripped = def
          .replace(/-- H1-GATE-A[\s\S]*?-- \/H1-GATE-A/, '')
          .replace(/-- H1-GATE-B[\s\S]*?-- \/H1-GATE-B/, '');
        expect(stripped.length).toBeLessThan(def.length);
        expect(stripped).not.toContain('OBLIGATION_AWAITING_APPROVAL');
        await sql.raw(stripped).execute(trx);
        const call = async (a: ResolveArgs): Promise<string> => {
          const sha = `${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
          await sql`INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
              VALUES (${sha}, ${admin.id}::uuid, 'STEP_UP', 'SETTLEMENT_RESOLVE', ${payloadSha256(signedResolution(id, a))}, now() + interval '60 seconds', now())`.execute(
            trx,
          );
          const cas = (
            await sql<{
              u: string;
              a: number;
            }>`SELECT updated_at::text AS u, attempts AS a FROM commerce.settlement_obligation WHERE id = ${id}::uuid`.execute(
              trx,
            )
          ).rows[0];
          await sql`SAVEPOINT stripped`.execute(trx);
          try {
            await sql`SELECT commerce.api_resolve_obligation(${admin.id}::uuid, ${sha}::bpchar, ${id}::uuid, ${a.action}::text, ${cas?.u ?? ''}::timestamptz, ${cas?.a ?? 0}::integer,
                ${a.resolution ?? null}::text, ${a.ref ?? null}::text, ${a.note}::text, NULL::text, ${payeeOf(a)}::boolean)`.execute(
              trx,
            );
            await sql`RELEASE SAVEPOINT stripped`.execute(trx);
            return 'OK';
          } catch (error) {
            await sql`ROLLBACK TO SAVEPOINT stripped`.execute(trx);
            return `${pgErrorCode(error) ?? ''}:${error instanceof Error ? error.message : ''}`;
          }
        };
        expect(await call(CLAIM)).toBe('42501:REFUND_AWAITING_FROZEN');
        expect(await call(SETTLE_PAID)).toBe('42501:REFUND_AWAITING_FROZEN');
        // ABORT_CLAIM with no gates is a body-only no-op on ops_resolution (NULL -> NULL): it writes one ABORT audit row and moves updated_at, nothing else
        expect(await call(ABORT)).toBe('OK');
        const after =
          (
            await sql<{
              r: Record<string, unknown>;
            }>`SELECT to_jsonb(s) AS r FROM commerce.settlement_obligation s WHERE id = ${id}::uuid`.execute(
              trx,
            )
          ).rows[0]?.r ?? {};
        const { updated_at: _u, ...rest } = after;
        const { updated_at: _b, ...restBefore } = before;
        expect(rest).toEqual(restBefore);
        expect(after['status']).toBe('AWAITING_APPROVAL');
        expect(after['released_at']).toBeNull();
        expect(after['ops_resolution']).toBeNull();
        expect(
          (
            await sql<{
              n: string;
            }>`SELECT count(*) AS n FROM commerce.settlement_resolution_audit WHERE obligation_id = ${id}::uuid AND action = 'ABORT_CLAIM'`.execute(
              trx,
            )
          ).rows[0]?.n,
        ).toBe('1');
      });
      expect(rowOf(id)).toBe(beforeText); // the control rolled back: the persisted row is the seeded one
      expect(auditCount(id)).toBe(0);
    });

    it('FAILING CONTROL B (catalog scan): the functions that name released_at or the PENDING status are EXACTLY the pinned allow-list; no api_*, fn_redact_comment, consume_webauthn_challenge or *role_permission* function is among them; a probe that does is reported', async () => {
      const scan = async (trx: QueryExecutorProvider): Promise<string[]> =>
        (
          await sql<{ f: string }>`
            SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname IN ('commerce', 'ops', 'identity', 'compliance', 'fb') AND p.prosrc ~ 'released_at|''PENDING'''
             ORDER BY 1`.execute(trx)
        ).rows.map((r) => r.f);
      // ENG-T8 P13 (ARCHITECT-P12-BE2-EXIT section 2, B): the audited retry READS the status to refuse a closed obligation; the assertion below proves it writes no obligation
      const READS_ONLY = 'commerce.api_retry_obligation_now(uuid,character,uuid,text)';
      // 0042 (gate R5, R5-H1): the insert fence of the ops-api login compares the status of a new row with 'PENDING'; it writes nothing either
      const INSERT_FENCE = 'commerce.guard_so_ops_insert()';
      const PINNED = [
        READS_ONLY,
        'commerce.guard_refund_obligation()',
        INSERT_FENCE,
        'commerce.ops_enqueue_mail(uuid,text)',
        'commerce.refund_approve_core(uuid,uuid,character,text,text)',
      ];
      expect(await scan(it$.db)).toEqual(PINNED);
      for (const reader of [READS_ONLY, INSERT_FENCE]) {
        const body = (
          await sql<{
            src: string;
          }>`SELECT prosrc AS src FROM pg_proc WHERE oid = ${reader}::regprocedure`.execute(it$.db)
        ).rows[0]?.src;
        expect(body, reader).toMatch(/'PENDING'/);
        expect(body, reader).not.toMatch(
          /released_at|INSERT\s+INTO\s+commerce[.]settlement_obligation|UPDATE\s+commerce|DELETE\s|SET\s+status/i,
        );
      }
      for (const name of (await scan(it$.db)).filter((f) => f !== READS_ONLY))
        expect(name).not.toMatch(/\.api_|fn_redact_comment|consume_webauthn_challenge|role_permission/);
      await inRolledBackMigratorTx(async (trx) => {
        await sql`CREATE FUNCTION commerce.api_h1_probe() RETURNS void LANGUAGE sql AS $$ UPDATE commerce.settlement_obligation SET released_at = now() WHERE false $$`.execute(
          trx,
        );
        expect(await scan(trx)).toContain('commerce.api_h1_probe()');
      });
    });
  });
});
