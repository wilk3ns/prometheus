import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebAuthnAssertion } from '@prometheus/contracts';
import { connectAs, pgErrorCode, type Database } from '@prometheus/db';
import { AdminSqlError, adminCleanupTx, adminSql, itConnection, withRawLogin } from '@prometheus/db/testing';
import { SimpleWebAuthnVerifier } from '@prometheus/infra-adapters/webauthn';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { AssertionAuditor, KyselyAssertionAuditStore, TicketIncidentSink } from '../src/modules/ops/index.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { ORIGIN, RP_ID, openOpsApiIt, type OpsApiIt } from './support/ops-api-it.js';
import { assertionOf, consumeIn, storeStepUp } from './support/step-up-it.js';

/**
 * [T6-M-C3][P2 item 2][R-STEPUP-1, ADR-020 detective control, 0021 residual] the independent auditor over the REAL database as `app_core`: a well-formed assertion whose
 * signature was never made by the key (the 0021 PoC) is FAIL and a P0; the honest control is PASS and raises nothing; the verdict table is append-only; and the ops-api
 * login (which INHERITS `app_core`) cannot pre-write a PASS for its own forgery.
 */
describe('[T6-M-C3][R-STEPUP-1] the step-up proof auditor', () => {
  let it$: OpsApiIt;
  let appDb: Database;
  let clock: string;
  const mine: string[] = [];
  const verdictOf = (sha: string): string =>
    adminSql(
      `SELECT verdict || '|' || reason_code FROM ops.webauthn_assertion_verdict WHERE challenge_sha256 = '${sha}'`,
    );
  const p0 = (sha: string): string =>
    adminSql(
      `SELECT priority || ' ' || category FROM ops.discrepancy_ticket WHERE dedupe_key = 'stepup-assertion-fail:${sha.slice(0, 16)}'`,
    );
  const auditor = (db: Database = appDb) =>
    new AssertionAuditor({
      store: new KyselyAssertionAuditStore(db),
      verifier: new SimpleWebAuthnVerifier(),
      incidents: new TicketIncidentSink(db, createUuidV7Generator(systemClock)),
      rpId: RP_ID,
      origin: ORIGIN,
    });
  /** Audits until the backlog of earlier files is drained (50 per run). */
  const drain = async (): Promise<void> => {
    for (let i = 0; i < 40; i += 1) if ((await auditor().run()).checked < 50) return;
  };
  const consumeSigned = async (
    who: Awaited<ReturnType<OpsApiIt['admin']>>,
    forge: boolean,
  ): Promise<string> => {
    const stored = await storeStepUp(it$, who, 'HUMAN_TAKEOVER');
    const real = assertionOf(who, stored.challenge);
    const assertion: WebAuthnAssertion = forge
      ? {
          ...real.assertion,
          response: { ...real.assertion.response, signature: randomBytes(64).toString('base64url') },
        }
      : real.assertion;
    const out = await it$.store.atomically((tx) =>
      consumeIn(tx, who, stored, { assertion, signCount: real.signCount }),
    );
    expect(out.consumed).toBe(true);
    mine.push(stored.sha);
    return stored.sha;
  };

  beforeAll(async () => {
    clock = fileClock();
    it$ = await openOpsApiIt();
    appDb = await connectAs('app_core', itConnection('app_core'));
  });
  afterAll(async () => {
    adminCleanupTx([
      `DELETE FROM ops.webauthn_assertion_verdict WHERE challenge_sha256 = ANY ('{${mine.join(',')}}'::text[])`,
    ]);
    retireStateSince(clock);
    await appDb?.destroy();
    await it$?.close();
  });

  it('the honest assertion is PASS and raises nothing; the forged one (well-formed, unsigned: the 0021 PoC) is FAIL SIGNATURE_INVALID and exactly one P0 STEP_UP_ASSERTION_INVALID', async () => {
    const who = await it$.admin('OPS_MANAGER');
    const honest = await consumeSigned(who, false);
    const forged = await consumeSigned(who, true);
    await drain();
    expect(verdictOf(honest)).toBe('PASS|SIGNATURE_VALID');
    expect(verdictOf(forged)).toBe('FAIL|SIGNATURE_INVALID');
    expect(p0(honest)).toBe('');
    expect(p0(forged)).toBe('P0 STEP_UP_ASSERTION_INVALID');
    await drain(); // a second pass audits nothing twice and pages nothing twice
    expect(
      Number(
        adminSql(
          `SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = 'stepup-assertion-fail:${forged.slice(0, 16)}'`,
        ),
      ),
    ).toBe(1);
    // the page names the challenge, the purpose and the action; no payload and no key material
    const summary = adminSql(
      `SELECT summary_struct::text FROM ops.discrepancy_ticket WHERE dedupe_key = 'stepup-assertion-fail:${forged.slice(0, 16)}'`,
    );
    expect(JSON.parse(summary)).toEqual({
      challengeSha256: forged,
      purpose: 'STEP_UP',
      actionType: 'HUMAN_TAKEOVER',
      reason: 'SIGNATURE_INVALID',
    });
  });

  it('the verdict table is append-only: app_core cannot UPDATE or DELETE (42501), and not even a superuser can (the trigger)', async () => {
    const who = await it$.admin('STUDENT_SUPPORT');
    const sha = await consumeSigned(who, false);
    await drain();
    expect(verdictOf(sha)).toBe('PASS|SIGNATURE_VALID');
    for (const statement of [
      sql`UPDATE ops.webauthn_assertion_verdict SET verdict = 'PASS', reason_code = 'SIGNATURE_VALID' WHERE challenge_sha256 = ${sha}`,
      sql`DELETE FROM ops.webauthn_assertion_verdict WHERE challenge_sha256 = ${sha}`,
    ]) {
      const error = await statement.execute(appDb).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(pgErrorCode(error)).toBe('42501');
    }
    expect(() =>
      adminSql(
        `UPDATE ops.webauthn_assertion_verdict SET verdict = 'FAIL', reason_code = 'SIGNATURE_INVALID' WHERE challenge_sha256 = '${sha}'`,
      ),
    ).toThrow(AdminSqlError);
    expect(() =>
      adminSql(`DELETE FROM ops.webauthn_assertion_verdict WHERE challenge_sha256 = '${sha}'`),
    ).toThrow(/ADMIN_AUDIT_LOG_APPEND_ONLY/);
    expect(verdictOf(sha)).toBe('PASS|SIGNATURE_VALID');
  });

  it('[M-1] the guard keys on the LOGIN too: an ops-api login that can SET ROLE app_core (a SET TRUE grant, the T8 IaC mistake) is still refused 42501; the dev profile holds SET FALSE; the failing control is a plain app_core login, which writes', async () => {
    const who = await it$.admin('SUPER_ADMIN');
    const sha = await consumeSigned(who, true);
    const role = `it_m1_setter_${randomBytes(4).toString('hex')}`;
    const password = randomBytes(12).toString('hex');
    // the production-shaped mistake: a member of ops_api that may SET ROLE to app_core (and so shed `current_user IN ops_api`)
    adminSql(
      `CREATE ROLE ${role} LOGIN PASSWORD '${password}'; GRANT ops_api TO ${role} WITH INHERIT TRUE, SET FALSE; GRANT app_core TO ${role} WITH INHERIT TRUE, SET TRUE`,
    );
    try {
      const verdictInsert = `INSERT INTO ops.webauthn_assertion_verdict (challenge_sha256, verdict, reason_code) VALUES ('${sha}', 'PASS', 'SIGNATURE_VALID')`;
      const refused = await withRawLogin({ user: role, password }, async (session) => {
        await session.query('SET ROLE app_core');
        return session.query(verdictInsert).then(
          () => undefined,
          (e: unknown) => e,
        );
      });
      expect(pgErrorCode(refused)).toBe('42501');
      expect((refused as Error).message).toContain('VERDICT_WRITER_IS_NOT_AN_AUDITOR');
      expect(
        adminSql(`SELECT count(*) FROM ops.webauthn_assertion_verdict WHERE challenge_sha256 = '${sha}'`),
      ).toBe('0');
      // the dev profile of the real ops-api login holds no SET on the roles it inherits (db:verify asserts the same on a scratch database)
      expect(
        adminSql(
          `SELECT count(*) FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles m ON m.oid = am.member WHERE m.rolname = 'ops_api_server' AND g.rolname IN ('app_core', 'ops_api') AND am.set_option`,
        ),
      ).toBe('0');
    } finally {
      adminSql(`DROP ROLE ${role}`);
    }
    // control: the auditor's own login (app_core, no ops_api membership) writes a verdict for the same challenge
    await sql`INSERT INTO ops.webauthn_assertion_verdict (challenge_sha256, verdict, reason_code) VALUES (${sha}, 'FAIL', 'SIGNATURE_INVALID')`.execute(
      appDb,
    );
    expect(verdictOf(sha)).toBe('FAIL|SIGNATURE_INVALID');
  });

  it('the ops-api login (no longer inheriting app_core, T8 0034) cannot pre-write a PASS for its own forgery: refused by the missing INSERT grant, and still refused with the trigger guard removed (failing control: the grant is the fence now, the trigger the second one)', async () => {
    const who = await it$.admin('SUPER_ADMIN');
    const guarded = await consumeSigned(who, true);
    const preWrite = (sha: string) =>
      sql`INSERT INTO ops.webauthn_assertion_verdict (challenge_sha256, verdict, reason_code) VALUES (${sha}, 'PASS', 'SIGNATURE_VALID')`.execute(
        it$.db,
      );
    const refused = await preWrite(guarded).then(
      () => undefined,
      (e: unknown) => e,
    );
    // was: 42501 VERDICT_WRITER_IS_NOT_AN_AUDITOR (the trigger, reached through the inherited INSERT); now 42501 one layer earlier: the table privilege
    expect(pgErrorCode(refused)).toBe('42501');
    expect((refused as Error).message).toContain('permission denied for table webauthn_assertion_verdict');
    await drain();
    expect(verdictOf(guarded)).toBe('FAIL|SIGNATURE_INVALID');

    // LIVE PROOF OF THE SECOND FENCE (reviewer P2 M-3): grant the login INSERT for the duration of the test. The trigger alone must still refuse; with the trigger disabled the forgery is
    // waved through (so the trigger is what holds once a grant is ever wrong); the grant and the trigger are put back in a finally.
    const forged = await consumeSigned(who, true);
    adminSql('GRANT INSERT ON ops.webauthn_assertion_verdict TO ops_api');
    try {
      const byTrigger = await preWrite(forged).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(pgErrorCode(byTrigger)).toBe('42501');
      expect((byTrigger as Error).message).toContain('VERDICT_WRITER_IS_NOT_AN_AUDITOR');
      adminSql('ALTER TABLE ops.webauthn_assertion_verdict DISABLE TRIGGER trg_awv_insert_guard');
      try {
        await preWrite(forged);
        await drain();
        expect(verdictOf(forged)).toBe('PASS|SIGNATURE_VALID'); // the control: without the trigger the forgery is waved through
        expect(p0(forged)).toBe('');
      } finally {
        adminSql('ALTER TABLE ops.webauthn_assertion_verdict ENABLE TRIGGER trg_awv_insert_guard');
      }
    } finally {
      adminSql('REVOKE INSERT ON ops.webauthn_assertion_verdict FROM ops_api');
    }
    expect(
      adminSql("SELECT has_table_privilege('ops_api_server', 'ops.webauthn_assertion_verdict', 'INSERT')"),
    ).toBe('f');
  });

  it('an assertion whose credential row is gone cannot be verified: FAIL CREDENTIAL_UNKNOWN and a P0', async () => {
    const who = await it$.admin('OPS_MANAGER');
    const sha = await consumeSigned(who, false);
    adminCleanupTx([
      `DELETE FROM ops.admin_credential WHERE credential_id = '\\x${who.auth.credentialId.toString('hex')}'`,
    ]);
    await drain();
    expect(verdictOf(sha)).toBe('FAIL|CREDENTIAL_UNKNOWN');
    expect(p0(sha)).toBe('P0 STEP_UP_ASSERTION_INVALID');
  });
});
