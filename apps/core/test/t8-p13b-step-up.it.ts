import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebAuthnAssertion } from '@prometheus/contracts';
import { connectAs, type Database } from '@prometheus/db';
import { AdminSqlError, adminSql, itConnection, withSuperuserSessions } from '@prometheus/db/testing';
import { createUuidV7Generator, sha256Hex, systemClock } from '@prometheus/kernel';
import { wireSecurityWatch, type SecurityWatch } from '../src/composition/security-watch.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { ORIGIN, RP_ID, openOpsApiIt, type OpsApiIt, type TestAdmin } from './support/ops-api-it.js';
import { assertionOf, optionsFor, storeStepUp, type StoredStepUp } from './support/step-up-it.js';

/**
 * [ENG-T8 P13b, reviewer R3 M-2][ARCHITECT-R3-STEPUP-RULING][migration 0041] A step-up is consumed only after the core, a login the ops-api cannot act as, has checked the signature of exactly the bytes
 * that are presented. Everything the attacker does here runs as the REAL `ops_api_server` login, with the exact calls its own code makes; what the core does runs as the real `app_core`.
 */
const buf = (b64u: string): Buffer => Buffer.from(b64u, 'base64url');

interface Bytes {
  readonly credentialId: Buffer;
  readonly clientData: Buffer;
  readonly authData: Buffer;
  readonly signature: Buffer;
  readonly signCount: number;
}
const bytesOf = (a: WebAuthnAssertion, signCount: number): Bytes => ({
  credentialId: buf(a.rawId),
  clientData: buf(a.response.clientDataJSON),
  authData: buf(a.response.authenticatorData),
  signature: buf(a.response.signature),
  signCount,
});

async function refusalOf(work: Promise<unknown>): Promise<{ code: string; message: string } | 'ACCEPTED'> {
  try {
    await work;
    return 'ACCEPTED';
  } catch (error) {
    const e = error as { code?: string; message?: string };
    return { code: e.code ?? '', message: e.message ?? '' };
  }
}
const NOT_VERIFIED = { code: '42501', message: 'STEP_UP_NOT_VERIFIED' };

describe('[ENG-T8 P13b][M-2] the database refuses a step-up the core has not verified', () => {
  /** An ops-api whose core is down; `watch` is the core, run by hand. */
  let it$: OpsApiIt;
  let appDb: Database;
  let watch: SecurityWatch;
  let admin: TestAdmin;
  let clock: string;

  beforeAll(async () => {
    clock = fileClock();
    it$ = await openOpsApiIt({ withoutCore: true });
    appDb = await connectAs('app_core', itConnection('app_core'));
    watch = wireSecurityWatch({
      db: appDb,
      ids: createUuidV7Generator(systemClock),
      opsWebAuthn: { rpId: RP_ID, origin: ORIGIN },
      now: () => new Date(),
      log: () => undefined,
    });
    admin = await it$.admin('SUPER_ADMIN');
  });
  afterAll(async () => {
    retireStateSince(clock);
    await appDb?.destroy();
    await it$?.close();
  });

  const submit = (sha: string, b: Bytes) =>
    sql`INSERT INTO ops.step_up_submission (challenge_sha256, credential_id, client_data_json, authenticator_data, signature)
        VALUES (${sha}, ${b.credentialId}, ${b.clientData}, ${b.authData}, ${b.signature})`.execute(it$.db);
  const consume = (sha: string, b: Bytes, adminId = admin.id) =>
    sql`SELECT ops.consume_webauthn_challenge(${sha}::bpchar, 'STEP_UP', ${adminId}::uuid, ${b.credentialId}, ${b.signCount}::bigint, ${b.clientData}, ${b.authData}, ${b.signature})`.execute(
      it$.db,
    );
  const consumedAt = (sha: string): string =>
    adminSql(
      `SELECT coalesce(consumed_at::text, 'LIVE') FROM ops.admin_webauthn_challenge WHERE challenge_sha256 = '${sha}'`,
    );
  const counterOf = (who: TestAdmin): string =>
    adminSql(
      `SELECT k.sign_count FROM ops.admin_credential_counter k JOIN ops.admin_credential c ON c.credential_id = k.credential_id WHERE c.admin_user_id = '${who.id}'`,
    );
  const verdicts = (sha: string): string =>
    adminSql(
      `SELECT string_agg(verdict || '|' || reason_code, ',' ORDER BY verified_at) FROM ops.step_up_verification WHERE challenge_sha256 = '${sha}'`,
    );
  const openPages = (): number =>
    Number(
      adminSql(
        "SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = 'stepup-submission-fail:ops-api' AND priority = 'P0'",
      ),
    );

  const signedStepUp = async (): Promise<{ stored: StoredStepUp; bytes: Bytes }> => {
    const stored = await storeStepUp(it$, admin, 'PROMO_MINT');
    const { assertion, signCount } = assertionOf(admin, stored.challenge);
    return { stored, bytes: bytesOf(assertion, signCount) };
  };
  /** The reviewer's probe (R3 M-2): everything the ops-api's login can make up by itself, with a signature nobody made. */
  const forgedStepUp = async (): Promise<{ sha: string; bytes: Bytes }> => {
    const stored = await storeStepUp(it$, admin, 'PROMO_MINT');
    const { assertion, signCount } = assertionOf(admin, stored.challenge);
    return {
      sha: stored.sha,
      bytes: { ...bytesOf(assertion, signCount), signature: randomBytes(70) },
    };
  };

  it("the reviewer's probe, as the real login: a forged assertion is 42501 before the core has looked, after it has looked, and the core pages one P0; the signed control is accepted", async () => {
    const forged = await forgedStepUp();
    await submit(forged.sha, forged.bytes);
    expect(await refusalOf(consume(forged.sha, forged.bytes))).toEqual(NOT_VERIFIED);
    const before = openPages();
    expect(await watch.stepUps.run()).toEqual({ passed: 0, failed: 1 });
    expect(verdicts(forged.sha)).toBe('FAIL|SIGNATURE_INVALID');
    expect(await refusalOf(consume(forged.sha, forged.bytes))).toEqual(NOT_VERIFIED);
    expect(consumedAt(forged.sha)).toBe('LIVE');
    expect(openPages()).toBe(1);
    expect(before).toBe(0);
    // a second forgery repeats the open page, it does not open another
    const again = await forgedStepUp();
    await submit(again.sha, again.bytes);
    await watch.stepUps.run();
    expect(openPages()).toBe(1);

    const real = await signedStepUp();
    await submit(real.stored.sha, real.bytes);
    expect(await watch.stepUps.run()).toEqual({ passed: 1, failed: 0 });
    expect(await refusalOf(consume(real.stored.sha, real.bytes))).toBe('ACCEPTED');
  });

  it('FAILING CONTROL: with the check taken out of the definer, the same forged assertion is accepted (so the probe above tests that check)', async () => {
    const forged = await forgedStepUp();
    const b = forged.bytes;
    const hex = (bytes: Buffer): string => `decode('${bytes.toString('hex')}', 'hex')`;
    const call = `SELECT ops.consume_webauthn_challenge('${forged.sha}', 'STEP_UP', '${admin.id}', ${hex(b.credentialId)}, ${b.signCount}, ${hex(b.clientData)}, ${hex(b.authData)}, ${hex(b.signature)}) AS role`;
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const definition =
        (
          await s.query<{ d: string }>(
            "SELECT pg_get_functiondef('ops.consume_webauthn_challenge(bpchar,text,uuid,bytea,bigint,bytea,bytea,bytea)'::regprocedure) AS d",
          )
        )[0]?.d ?? '';
      const without = definition.replace(
        /IF p_purpose = 'STEP_UP' AND NOT EXISTS \([\s\S]*?STEP_UP_NOT_VERIFIED[\s\S]*?END IF;/,
        '',
      );
      expect(without.length).toBeLessThan(definition.length);
      for (const [body, expected] of [
        [definition, NOT_VERIFIED],
        [without, 'ACCEPTED'],
      ] as const) {
        await s.query('BEGIN');
        try {
          await s.query(`SET LOCAL ROLE migrator; ${body}; SET LOCAL ROLE ops_api`);
          expect(await refusalOf(s.query(call))).toEqual(expected);
        } finally {
          await s.query('ROLLBACK');
        }
      }
    });
    expect(consumedAt(forged.sha)).toBe('LIVE');
  });

  it('a verification is for exactly those bytes, that credential and that challenge: any other is 42501, and removing the verification refuses the honest one too', async () => {
    const { stored, bytes } = await signedStepUp();
    await submit(stored.sha, bytes);
    await watch.stepUps.run();
    expect(verdicts(stored.sha)).toBe('PASS|SIGNATURE_VALID');
    const flipped = Buffer.from(bytes.signature);
    flipped.writeUInt8(flipped.readUInt8(20) ^ 1, 20);
    expect(await refusalOf(consume(stored.sha, { ...bytes, signature: flipped }))).toEqual(NOT_VERIFIED);
    // the same client data with one more (ignored) member: still well formed, still this challenge
    const clientData = Buffer.from(
      JSON.stringify({ ...(JSON.parse(bytes.clientData.toString()) as object), extra: 1 }),
    );
    expect(await refusalOf(consume(stored.sha, { ...bytes, clientData }))).toEqual(NOT_VERIFIED);
    // another live credential of the same admin
    const second = randomBytes(32);
    adminSql(
      `SET LOCAL ROLE migrator; SELECT ops.enroll_admin_credential('${randomUUID()}', '${admin.id}', decode('${second.toString('hex')}', 'hex'),
         (SELECT public_key_cose FROM ops.admin_credential WHERE admin_user_id = '${admin.id}' LIMIT 1), decode(repeat('00', 16), 'hex'), ARRAY[]::text[], 0)`,
    );
    expect(await refusalOf(consume(stored.sha, { ...bytes, credentialId: second }))).toEqual(NOT_VERIFIED);
    // the PASS of one challenge does not carry another one
    const next = await signedStepUp();
    expect(await refusalOf(consume(next.stored.sha, next.bytes))).toEqual(NOT_VERIFIED);
    // the verification removed (as a superuser; nobody else can): refused; put back by the core: accepted
    adminSql(`DELETE FROM ops.step_up_verification WHERE challenge_sha256 = '${stored.sha}'`);
    expect(await refusalOf(consume(stored.sha, bytes))).toEqual(NOT_VERIFIED);
    await watch.stepUps.run();
    expect(await refusalOf(consume(stored.sha, bytes))).toBe('ACCEPTED');
  });

  it('the ops-api login cannot write a verification, alter one, or say anything about its own submission but the bytes', async () => {
    const { stored, bytes } = await signedStepUp();
    await submit(stored.sha, bytes);
    const digest = sql`ops.assertion_sha256(${bytes.clientData}, ${bytes.authData}, ${bytes.signature})`;
    const denied = async (work: Promise<unknown>): Promise<void> => {
      expect(await refusalOf(work)).toMatchObject({
        code: '42501',
        message: expect.stringContaining('permission denied') as string,
      });
    };
    await denied(
      sql`INSERT INTO ops.step_up_verification (challenge_sha256, credential_id, assertion_sha256, verdict, reason_code)
          VALUES (${stored.sha}, ${bytes.credentialId}, ${digest}, 'PASS', 'SIGNATURE_VALID')`.execute(
        it$.db,
      ),
    );
    await denied(sql`UPDATE ops.step_up_verification SET verdict = 'PASS'`.execute(it$.db));
    await denied(sql`DELETE FROM ops.step_up_verification`.execute(it$.db));
    await denied(
      sql`INSERT INTO ops.step_up_submission (challenge_sha256, credential_id, client_data_json, authenticator_data, signature, action_type, expires_at)
          VALUES (${stored.sha}, ${bytes.credentialId}, ${bytes.clientData}, ${bytes.authData}, ${randomBytes(70)}, 'FLAG_SET', now() + interval '1 day')`.execute(
        it$.db,
      ),
    );
    await denied(sql`UPDATE ops.step_up_submission SET signature = ${randomBytes(70)}`.execute(it$.db));
    await denied(
      sql`SELECT ops.assert_step_up_bound(${admin.id}::uuid, ${stored.sha}::bpchar, 'PROMO_MINT', '{}')`.execute(
        it$.db,
      ),
    );
    expect(verdicts(stored.sha)).toBe('');
  });

  it('[trg_suv_insert_guard] a login of the ops-api that was ALSO given app_core by mistake still cannot record one (the guard reads the login); the plain app_core control can', async () => {
    const { stored, bytes } = await signedStepUp();
    await submit(stored.sha, bytes);
    const insert = `INSERT INTO ops.step_up_verification (challenge_sha256, credential_id, assertion_sha256, verdict, reason_code)
      SELECT challenge_sha256, credential_id, assertion_sha256, 'PASS', 'SIGNATURE_VALID' FROM ops.step_up_submission WHERE challenge_sha256 = '${stored.sha}'`;
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const role = `it_p13b_${randomBytes(4).toString('hex')}`;
      for (const [login, expected] of [
        [role, 'refused'],
        ['app_core', 'recorded'],
      ] as const) {
        await s.query('BEGIN');
        try {
          await s.query(`CREATE ROLE ${role} LOGIN; GRANT ops_api, app_core TO ${role} WITH INHERIT TRUE, SET TRUE;
            SET LOCAL SESSION AUTHORIZATION ${login}; SET LOCAL ROLE app_core`);
          const got = await refusalOf(s.query(insert));
          if (expected === 'recorded') expect(got).toBe('ACCEPTED');
          else expect(got).toMatchObject({ code: '42501' });
        } finally {
          await s.query('ROLLBACK');
        }
      }
    });
  });

  it('[trg_sus_insert_guard, trg_sus_no_update, trg_suv_no_update] a submission needs a live STEP_UP challenge; what was submitted or verified never changes', async () => {
    const { bytes } = await signedStepUp();
    const refusal = { code: '42501', message: 'STEP_UP_SUBMISSION_NOT_LIVE' };
    expect(await refusalOf(submit(sha256Hex(randomBytes(32)), bytes))).toEqual(refusal);
    const expired = await storeStepUp(it$, admin, 'PROMO_MINT');
    adminSql(
      `SET LOCAL session_replication_role = replica; UPDATE ops.admin_webauthn_challenge SET created_at = now() - interval '90 seconds', expires_at = now() - interval '1 second' WHERE challenge_sha256 = '${expired.sha}'`,
    );
    expect(await refusalOf(submit(expired.sha, bytes))).toEqual(refusal);

    const done = await signedStepUp();
    await submit(done.stored.sha, done.bytes);
    await watch.stepUps.run();
    await consume(done.stored.sha, done.bytes);
    expect(await refusalOf(submit(done.stored.sha, { ...done.bytes, signature: randomBytes(70) }))).toEqual(
      refusal,
    );
    // the action and the lifetime are the challenge's, and the digest is of the bytes
    expect(
      adminSql(
        `SELECT s.action_type || '|' || (s.expires_at = c.expires_at)::text || '|' || (s.assertion_sha256 = ops.assertion_sha256(s.client_data_json, s.authenticator_data, s.signature))::text
           FROM ops.step_up_submission s JOIN ops.admin_webauthn_challenge c USING (challenge_sha256) WHERE s.challenge_sha256 = '${done.stored.sha}'`,
      ),
    ).toBe('PROMO_MINT|true|true');
    const update = (table: string): string =>
      `UPDATE ${table} SET credential_id = credential_id WHERE challenge_sha256 = '${done.stored.sha}'`;
    for (const table of ['ops.step_up_submission', 'ops.step_up_verification'])
      expect(() => adminSql(update(table))).toThrow(AdminSqlError);
    // FAILING CONTROL: without the insert guard a spent challenge takes another submission, with whatever digest its writer names
    adminSql(
      `BEGIN; ALTER TABLE ops.step_up_submission DISABLE TRIGGER trg_sus_insert_guard;
       INSERT INTO ops.step_up_submission SELECT challenge_sha256, credential_id, repeat('e', 64), action_type, client_data_json, authenticator_data, signature, submitted_at, expires_at
         FROM ops.step_up_submission WHERE challenge_sha256 = '${done.stored.sha}'; ROLLBACK`,
    );
  });

  it('two assertions never share a digest by moving a byte from one part to the next', () => {
    const d = (a: string, b: string, c: string): string =>
      adminSql(`SELECT ops.assertion_sha256('\\x${a}', '\\x${b}', '\\x${c}')`);
    expect(d('aabb', 'cc', 'dd')).toBe(d('aabb', 'cc', 'dd'));
    expect(new Set([d('aabb', 'cc', 'dd'), d('aa', 'bbcc', 'dd'), d('aabb', 'ccdd', '')]).size).toBe(3);
  });

  describe('through the ops-api', () => {
    const mint = async (api: OpsApiIt, who: TestAdmin, token: string) => {
      const payload = {
        code: `P13B${randomBytes(4).toString('hex').toUpperCase()}`,
        kind: 'IELTS_PARTNER',
        beneficiary_ref: 'it-partner-p13b',
        reason: 'p13b step-up fixture',
      };
      const sent = await api.stepUpOptions(token, 'PROMO_MINT', payload);
      if (sent.options === undefined) throw new Error(`options refused: ${sent.status}`);
      const sha = sha256Hex(buf(sent.options.challenge));
      const res = await api.request('POST', '/api/v1/admin/promos', {
        token,
        body: { payload, assertion: who.auth.assert(sent.options, ORIGIN) },
      });
      const codes = Number(
        adminSql(`SELECT count(*) FROM commerce.promo_code WHERE code = '${payload.code}'`),
      );
      return { res, sha, codes };
    };

    it('CORE DOWN: sign-in works, the action is 403 after the wait, nothing is consumed, the counter does not move, and the event says why; CORE UP (control): the same action is done', async () => {
      const token = await it$.login(admin);
      const before = counterOf(admin);
      it$.events.length = 0;
      const down = await mint(it$, admin, token);
      expect(down.res.status).toBe(403);
      expect(down.res.body['code']).toBe('STEP_UP_REQUIRED');
      expect(down.codes).toBe(0);
      expect(consumedAt(down.sha)).toBe('LIVE');
      expect(counterOf(admin)).toBe(before);
      expect(it$.events).toEqual([
        { kind: 'STEP_UP_REFUSED', reason: 'NOT_VERIFIED_BY_CORE', action: 'PROMO_MINT' },
      ]);

      const live = await openOpsApiIt();
      try {
        const who = await live.admin('SUPER_ADMIN');
        const up = await mint(live, who, await live.login(who));
        expect(up.res.status, JSON.stringify(up.res.body)).toBeLessThan(300);
        expect(up.codes).toBe(1);
        expect(consumedAt(up.sha)).not.toBe('LIVE');
        expect(verdicts(up.sha)).toBe('PASS|SIGNATURE_VALID');
      } finally {
        await live.close();
      }
    });
  });

  /** How many rows of the challenge, its submission and its verification are left. */
  const leftOf = (sha: string): string =>
    adminSql(
      `SELECT concat_ws('/', (SELECT count(*) FROM ops.admin_webauthn_challenge WHERE challenge_sha256 = '${sha}'), (SELECT count(*) FROM ops.step_up_submission WHERE challenge_sha256 = '${sha}'),
              (SELECT count(*) FROM ops.step_up_verification WHERE challenge_sha256 = '${sha}'))`,
    );
  const age = (sha: string, by: string): string =>
    adminSql(
      `SET LOCAL session_replication_role = replica; UPDATE ops.step_up_submission SET expires_at = now() - interval '${by}' WHERE challenge_sha256 = '${sha}'`,
    );
  const purgeOf = (sha: string): string =>
    `DELETE FROM ops.admin_webauthn_challenge WHERE challenge_sha256 = '${sha}'`;
  /** The login may purge an unspent challenge only once it expired more than an hour ago: refused while it is fresh, then aged past that. */
  const ageChallenge = async (sha: string): Promise<void> => {
    expect(await refusalOf(sql.raw(purgeOf(sha)).execute(it$.db))).toEqual({
      code: '42501',
      message: 'CHALLENGE_DELETE_FORBIDDEN',
    });
    adminSql(
      `SET LOCAL session_replication_role = replica; UPDATE ops.admin_webauthn_challenge SET created_at = now() - interval '121 minutes', expires_at = now() - interval '2 hours' WHERE challenge_sha256 = '${sha}'`,
    );
  };

  it('[R5][ARCHITECT M-2] a refused step-up survives the ops-api login purging its challenge; the login cannot delete the evidence itself, and the core purges it after 30 days, not before', async () => {
    const forged = await forgedStepUp();
    await submit(forged.sha, forged.bytes);
    await watch.stepUps.run();
    await ageChallenge(forged.sha);
    await sql.raw(purgeOf(forged.sha)).execute(it$.db);
    expect(leftOf(forged.sha)).toBe('0/1/1');
    expect(verdicts(forged.sha)).toBe('FAIL|SIGNATURE_INVALID');
    for (const table of ['step_up_submission', 'step_up_verification'])
      expect(await refusalOf(sql.raw(`DELETE FROM ops.${table}`).execute(it$.db)), table).toMatchObject({
        code: '42501',
      });
    expect(await refusalOf(sql`SELECT ops.purge_step_up_submissions()`.execute(it$.db))).toMatchObject({
      code: '42501',
    });
    age(forged.sha, '29 days 23 hours');
    await watch.stepUps.purge();
    expect(leftOf(forged.sha)).toBe('0/1/1');
    age(forged.sha, '30 days 1 minute');
    expect((await watch.stepUps.purge()).stepUpsPurged).toBeGreaterThanOrEqual(1);
    expect(leftOf(forged.sha)).toBe('0/0/0');
  });

  it('[R5] a submission whose challenge is purged before the core has looked is still judged and paged', async () => {
    const forged = await forgedStepUp();
    await submit(forged.sha, forged.bytes);
    await ageChallenge(forged.sha);
    await sql.raw(purgeOf(forged.sha)).execute(it$.db);
    expect(await watch.stepUps.run()).toEqual({ passed: 0, failed: 1 });
    expect(verdicts(forged.sha)).toBe('FAIL|SIGNATURE_INVALID');
  });

  it('[R5] FAILING CONTROL: with the foreign key of 0041 back, the same DELETE takes the verdict and the bytes with it', async () => {
    const forged = await forgedStepUp();
    await submit(forged.sha, forged.bytes);
    await watch.stepUps.run();
    await ageChallenge(forged.sha);
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      await s.query('BEGIN');
      try {
        await s.query(
          `ALTER TABLE ops.step_up_submission ADD CONSTRAINT it_0041_fk FOREIGN KEY (challenge_sha256) REFERENCES ops.admin_webauthn_challenge (challenge_sha256) ON DELETE CASCADE NOT VALID`,
        );
        await s.query('SET LOCAL SESSION AUTHORIZATION ops_api_server');
        await s.query(purgeOf(forged.sha));
        await s.query('RESET SESSION AUTHORIZATION');
        const [left] = await s.query<{ v: string }>(
          `SELECT (SELECT count(*) FROM ops.step_up_submission WHERE challenge_sha256 = '${forged.sha}') || '/' || (SELECT count(*) FROM ops.step_up_verification WHERE challenge_sha256 = '${forged.sha}') AS v`,
        );
        expect(left?.v).toBe('0/0');
      } finally {
        await s.query('ROLLBACK');
      }
    });
    expect(leftOf(forged.sha)).toBe('1/1/1');
  });

  it('an unspent challenge is purged by the ops-api; its submission and its verification stay for the core', async () => {
    const { stored, bytes } = await signedStepUp();
    await submit(stored.sha, bytes);
    await watch.stepUps.run();
    adminSql(
      `SET LOCAL session_replication_role = replica; UPDATE ops.admin_webauthn_challenge SET created_at = now() - interval '121 minutes', expires_at = now() - interval '2 hours' WHERE challenge_sha256 = '${stored.sha}'`,
    );
    await it$.store.purgeStaleChallenges();
    expect(leftOf(stored.sha)).toBe('0/1/1');
  });

  it('an assertion for another origin is not a step-up: the core fails it', async () => {
    const stored = await storeStepUp(it$, admin, 'PROMO_MINT');
    const assertion = admin.auth.assert(
      optionsFor(stored.challenge),
      'https://phish.example.eu',
    ) as unknown as WebAuthnAssertion;
    const bytes = bytesOf(assertion, admin.auth.signCount);
    await submit(stored.sha, bytes);
    await watch.stepUps.run();
    expect(verdicts(stored.sha)).toBe('FAIL|SIGNATURE_INVALID');
    expect(await refusalOf(consume(stored.sha, bytes))).toEqual(NOT_VERIFIED);
  });
});
