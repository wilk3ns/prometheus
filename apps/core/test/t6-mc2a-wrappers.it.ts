import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgErrorCode, toKysely } from '@prometheus/db';
import { adminSql } from '@prometheus/db/testing';
import { payloadSha256, sha256Hex } from '@prometheus/kernel';
import { STEP_UP_ACTIONS, type StepUpActionName } from '@prometheus/contracts';
import { KyselyCommentModeration } from '../src/modules/fb/index.js';
import { openOpsApiIt, type OpsApiIt, type TestAdmin } from './support/ops-api-it.js';

/**
 * [T6 M-C2a][architect M-C1 C1 section 3][guardrails: G8 WebAuthn step-up on every ops_admin capability, TC-21 residual 3] the migrator-owned
 * SECURITY DEFINER wrappers of 0020. Each one succeeds when the step-up challenge was consumed IN THE SAME TRANSACTION for ITS action (the shape
 * the ops-api runner produces: lock, consume, work), and every control is 42501: a challenge consumed in an earlier transaction, a challenge of
 * another action, a SUSPENDED admin, an unconsumed challenge, and a direct call of the underlying function from the `ops_api_server` login.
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

  /** A stored STEP_UP challenge for `action` of `who`; returns its hash. */
  const challengeFor = async (who: TestAdmin, action: StepUpActionName): Promise<string> => {
    const sha = sha256Hex(randomUUID());
    await it$.store.insertChallenge({
      challengeSha256: sha,
      adminId: who.id,
      purpose: 'STEP_UP',
      actionType: action,
      payloadSha256: payloadSha256({ probe: randomUUID() }),
      ttlSeconds: 60,
    });
    return sha;
  };

  /** What the runner does around an action: lock the challenge, consume it, run the work, in ONE transaction. */
  const inRunnerTx = <T>(
    sha: string,
    work: (db: ReturnType<typeof toKysely>) => Promise<T>,
    consume = true,
  ): Promise<T> =>
    it$.store.atomically(async (tx) => {
      if (consume) {
        const locked = await tx.lockChallenge(sha, 'STEP_UP');
        if (locked === undefined) throw new Error('the challenge is not usable');
        await tx.consumeChallenge(sha);
      }
      return work(toKysely(tx.scope));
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
  const obligation = (): string => {
    const id = randomUUID();
    adminSql(
      `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, reason_code, status)
         VALUES ('${id}', 'wr:${id}', 'DISPUTE', 'TEST', 'MANUAL_PAYOUT_REQUIRED')`,
    );
    // the resolution audit is append-only: the obligations that have audit rows stay in the (per-run) integration database; the mail row is not one of them
    cleanup.push(`DELETE FROM commerce.settlement_obligation WHERE dedupe_key = 'mail:manual:${id}'`);
    return id;
  };

  it('identity.api_correct_applicant_profile: succeeds with a challenge consumed in the transaction (the profile moves, its version bumps); the same call with the challenge unconsumed is 42501', async () => {
    const id = applicant();
    const before = adminSql(`SELECT profile_version FROM identity.applicant WHERE id = '${id}'`);
    const sha = await challengeFor(admin, 'PROFILE_CORRECTION');
    await inRunnerTx(sha, (db) =>
      sql`SELECT identity.api_correct_applicant_profile(${admin.id}::uuid, ${sha}::bpchar, ${id}::uuid, '1995-04-02'::date, 'AZ'::bpchar, 'AZ'::bpchar, NULL::timestamptz, NULL::bpchar)`.execute(
        db,
      ),
    );
    expect(
      adminSql(
        `SELECT profile_version || ':' || dob || ':' || citizenship_country FROM identity.applicant WHERE id = '${id}'`,
      ),
    ).toBe(`${Number(before) + 1}:1995-04-02:AZ`);
    const unused = await challengeFor(admin, 'PROFILE_CORRECTION');
    expect(
      (
        await refusal(
          inRunnerTx(
            unused,
            (db) =>
              sql`SELECT identity.api_correct_applicant_profile(${admin.id}::uuid, ${unused}::bpchar, ${id}::uuid, '1990-01-01'::date, 'AZ'::bpchar, 'AZ'::bpchar, NULL::timestamptz, NULL::bpchar)`.execute(
                db,
              ),
            false,
          ),
        )
      ).code,
    ).toBe('42501');
  });

  it('compliance.api_redact_order_pii: succeeds in the transaction; a challenge of ANOTHER action (OPS_MAIL_RESEND) is 42501', async () => {
    const order = randomUUID();
    const sha = await challengeFor(admin, 'ORDER_PII_REDACT');
    const out = await inRunnerTx(sha, (db) =>
      sql<{
        n: number;
      }>`SELECT compliance.api_redact_order_pii(${admin.id}::uuid, ${sha}::bpchar, ${order}::uuid, 'GDPR erasure request') AS n`.execute(
        db,
      ),
    );
    expect(out.rows[0]?.n).toBe(0); // an order with no PII rows: the wrapper passed, the function ran
    const wrong = await challengeFor(admin, 'OPS_MAIL_RESEND');
    expect(
      await refusal(
        inRunnerTx(wrong, (db) =>
          sql`SELECT compliance.api_redact_order_pii(${admin.id}::uuid, ${wrong}::bpchar, ${order}::uuid, 'GDPR erasure request')`.execute(
            db,
          ),
        ),
      ),
    ).toMatchObject({ code: '42501', message: 'STEP_UP_NOT_CONSUMED_IN_TX' });
  });

  it('commerce.api_enqueue_mail: succeeds in the transaction and is idempotent on its key; a challenge consumed in an EARLIER transaction is 42501', async () => {
    const source = obligation();
    const sha = await challengeFor(admin, 'OPS_MAIL_RESEND');
    const first = await inRunnerTx(sha, (db) =>
      sql<{
        inserted: boolean;
      }>`SELECT inserted FROM commerce.api_enqueue_mail(${admin.id}::uuid, ${sha}::bpchar, ${source}::uuid, 'manual')`.execute(
        db,
      ),
    );
    expect(first.rows[0]?.inserted).toBe(true);
    // the same (already consumed) challenge in a NEW transaction: refused before anything runs
    expect(
      await refusal(
        inRunnerTx(
          sha,
          (db) =>
            sql`SELECT * FROM commerce.api_enqueue_mail(${admin.id}::uuid, ${sha}::bpchar, ${source}::uuid, 'manual')`.execute(
              db,
            ),
          false,
        ),
      ),
    ).toMatchObject({ code: '42501', message: 'STEP_UP_NOT_CONSUMED_IN_TX' });
    const second = await challengeFor(admin, 'OPS_MAIL_RESEND');
    const again = await inRunnerTx(second, (db) =>
      sql<{
        inserted: boolean;
      }>`SELECT inserted FROM commerce.api_enqueue_mail(${admin.id}::uuid, ${second}::bpchar, ${source}::uuid, 'manual')`.execute(
        db,
      ),
    );
    expect(again.rows[0]?.inserted).toBe(false);
  });

  it('commerce.api_resolve_obligation: CLAIM, ABORT_CLAIM and SETTLE run through the audited function (operator_id is the admin id, never a free-text name); a SUSPENDED admin is 42501', async () => {
    const id = obligation();
    const call = async (
      args: {
        action: string;
        resolution?: string;
        ref?: string;
        note: string;
        ticket?: string;
        payee?: boolean;
      },
      who = admin,
    ) => {
      const sha = await challengeFor(who, 'SETTLEMENT_RESOLVE');
      await inRunnerTx(sha, (db) =>
        sql`SELECT commerce.api_resolve_obligation(${who.id}::uuid, ${sha}::bpchar, ${id}::uuid, ${args.action}, ${args.resolution ?? null}, ${args.ref ?? null}, ${args.note}, ${args.ticket ?? null}, ${args.payee ?? false})`.execute(
          db,
        ),
      );
    };
    await call({ action: 'CLAIM', note: 'CLAIM_FOR_WIRE_EXECUTION' });
    expect(adminSql(`SELECT ops_resolution FROM commerce.settlement_obligation WHERE id = '${id}'`)).toBe(
      'CLAIM_IN_PROGRESS',
    );
    await call({ action: 'ABORT_CLAIM', note: 'CLAIM_RELEASED_BY_OPERATOR' });
    expect(
      adminSql(
        `SELECT coalesce(ops_resolution, 'NULL') FROM commerce.settlement_obligation WHERE id = '${id}'`,
      ),
    ).toBe('NULL');
    await call({ action: 'CLAIM', note: 'CLAIM_FOR_WIRE_EXECUTION' });
    await call({
      action: 'SETTLE',
      resolution: 'PAID_MANUALLY',
      ref: 'wise:123456789',
      note: 'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
      ticket: 'OPS-12',
      payee: true,
    });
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
    const suspended = await it$.admin('FINANCE_ANALYST');
    const sha = await challengeFor(suspended, 'SETTLEMENT_RESOLVE');
    await it$.enrollment.suspend(suspended.email, 'it suspend');
    expect(
      await refusal(
        inRunnerTx(sha, (db) =>
          sql`SELECT commerce.api_resolve_obligation(${suspended.id}::uuid, ${sha}::bpchar, ${other}::uuid, 'CLAIM', NULL, NULL, 'CLAIM_FOR_WIRE_EXECUTION', NULL, false)`.execute(
            db,
          ),
        ),
      ),
    ).toMatchObject({ code: '42501' });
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
    const sha = await challengeFor(admin, 'FEEDBACK_COMMENT_REDACT');
    const changed = await it$.store.atomically(async (tx) => {
      await tx.lockChallenge(sha, 'STEP_UP');
      await tx.consumeChallenge(sha);
      return moderation.redactComment(tx.scope, {
        eventId: event,
        adminId: admin.id,
        challengeSha256: sha,
        reason: 'abusive wording',
      });
    });
    expect(changed).toBe(true);
    expect(
      adminSql(
        `SELECT comment_redacted || ':' || sentiment || ':' || reason_codes::text FROM fb.ai_feedback_event WHERE id = '${event}'`,
      ),
    ).toBe('[REMOVED]:DOWN:{}');
    const sha2 = await challengeFor(admin, 'FEEDBACK_COMMENT_REDACT');
    const again = await it$.store.atomically(async (tx) => {
      await tx.lockChallenge(sha2, 'STEP_UP');
      await tx.consumeChallenge(sha2);
      return moderation.redactComment(tx.scope, {
        eventId: event,
        adminId: admin.id,
        challengeSha256: sha2,
        reason: 'abusive wording',
      });
    });
    expect(again).toBe(false);
    const sha3 = await challengeFor(admin, 'FEEDBACK_COMMENT_REDACT');
    expect(
      (
        await refusal(
          it$.store.atomically((tx) =>
            moderation.redactComment(tx.scope, {
              eventId: event,
              adminId: admin.id,
              challengeSha256: sha3,
              reason: 'abusive wording',
            }),
          ),
        )
      ).code,
    ).toBe('42501');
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
});
