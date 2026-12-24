import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SoftAuthenticator } from '@prometheus/infra-adapters/testing';
import type { WebAuthnAssertion } from '@prometheus/contracts';
import { pgErrorCode } from '@prometheus/db';
import { adminSql } from '@prometheus/db/testing';
import type { WebAuthnVerifierPort } from '@prometheus/infra-ports';
import { payloadSha256, sha256Hex } from '@prometheus/kernel';
import { AdminActionRunner, type AdminStore, type SecurityEvent } from '../src/modules/admin/index.js';
import { testIds } from './support/ids.js';
import { allowAllLimiter, openOpsApiIt, type OpsApiIt, type TestAdmin } from './support/ops-api-it.js';
import { assertionOf, asMigrator, consumeIn, passByCore, storeStepUp } from './support/step-up-it.js';

/**
 * [T6 M-C2a][reviewer M-1][architect M-C2 C2 section 1][guardrails: G8 WebAuthn step-up on every ops_admin capability; RT security: a compromised ops-api
 * cannot mint the in-transaction proof] the WebAuthn challenge plane of 0021. The ONE consumption path is `ops.consume_webauthn_challenge`; the challenge
 * row is write-once; the assertion is retained. Everything here runs as the real `ops_api_server` login. A failing control is expected to FAIL with the
 * named error; a control that must pass says so.
 */
describe('[T6-M-C2a][M-1] the challenge plane: one consume path, a write-once challenge, a retained assertion', () => {
  let it$: OpsApiIt;
  let admin: TestAdmin;

  beforeAll(async () => {
    it$ = await openOpsApiIt();
    admin = await it$.admin('OPS_MANAGER');
  });
  afterAll(async () => {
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

  interface Raw {
    readonly sha: string;
    readonly who: TestAdmin;
    readonly assertion: WebAuthnAssertion;
    readonly count: number;
    readonly purpose?: 'LOGIN' | 'STEP_UP';
    readonly adminId?: string;
    readonly credentialIdB64u?: string;
    /** The core has not verified these bytes (0041). */
    readonly unverified?: true;
  }
  const rawConsume = (a: Raw) => {
    const r = a.assertion.response;
    if ((a.purpose ?? 'STEP_UP') === 'STEP_UP' && a.unverified !== true)
      passByCore(a.sha, a.credentialIdB64u ?? a.who.auth.credentialIdB64u, a.assertion);
    return sql<{ role: string }>`
      SELECT ops.consume_webauthn_challenge(${a.sha}::bpchar, ${a.purpose ?? 'STEP_UP'}, ${a.adminId ?? a.who.id}::uuid,
             ${Buffer.from(a.credentialIdB64u ?? a.who.auth.credentialIdB64u, 'base64url')}, ${a.count}::bigint,
             ${Buffer.from(r.clientDataJSON, 'base64url')}, ${Buffer.from(r.authenticatorData, 'base64url')}, ${Buffer.from(r.signature, 'base64url')}) AS role`.execute(
      it$.db,
    );
  };
  const assertionRows = (sha: string): number =>
    Number(adminSql(`SELECT count(*) FROM ops.admin_webauthn_assertion WHERE challenge_sha256 = '${sha}'`));
  const consumedAt = (sha: string): string =>
    adminSql(
      `SELECT coalesce(consumed_at::text, 'NULL') FROM ops.admin_webauthn_challenge WHERE challenge_sha256 = '${sha}'`,
    );

  it('CONTROL (must pass): a real soft-authenticator step-up is consumed by the definer, returns the admin role, advances the counter, and writes EXACTLY ONE retained assertion row bound to the challenge', async () => {
    const stored = await storeStepUp(it$, admin, 'HUMAN_TAKEOVER');
    const made = assertionOf(admin, stored.challenge);
    const out = await rawConsume({
      sha: stored.sha,
      who: admin,
      assertion: made.assertion,
      count: made.signCount,
    });
    expect(out.rows[0]?.role).toBe('OPS_MANAGER');
    expect(consumedAt(stored.sha)).not.toBe('NULL');
    expect(assertionRows(stored.sha)).toBe(1);
    expect(
      adminSql(
        `SELECT purpose || ':' || action_type || ':' || asserted_sign_count || ':' || (admin_user_id = '${admin.id}')::text FROM ops.admin_webauthn_assertion WHERE challenge_sha256 = '${stored.sha}'`,
      ),
    ).toBe(`STEP_UP:HUMAN_TAKEOVER:${made.signCount}:true`);
    expect(
      adminSql(
        `SELECT sign_count FROM ops.admin_credential_counter WHERE credential_id = decode('${admin.auth.credentialId.toString('hex')}', 'hex')`,
      ),
    ).toBe(String(made.signCount));
  });

  it('CONTROL (must pass): created_at supplied as now() - 1 h is overwritten by the database (the TTL CHECKs bind to the real insert time)', async () => {
    const challenge = randomBytes(32);
    const sha = sha256Hex(challenge);
    await sql`INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, created_at, expires_at)
        VALUES (${sha}, ${admin.id}::uuid, 'STEP_UP', 'HUMAN_TAKEOVER', ${payloadSha256({ p: 1 })}, now() - interval '1 hour', now() + interval '60 seconds')`.execute(
      it$.db,
    );
    expect(
      Number(
        adminSql(
          `SELECT extract(epoch FROM now() - created_at) FROM ops.admin_webauthn_challenge WHERE challenge_sha256 = '${sha}'`,
        ),
      ),
    ).toBeLessThan(30);
  });

  it('FAILING CONTROL: an INSERT with consumed_at set is 42501 CHALLENGE_INSERT_CONSUMED (the ops-api login cannot mint a pre-consumed proof)', async () => {
    const sha = sha256Hex(randomBytes(32));
    expect(
      await refusal(
        sql`INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
          VALUES (${sha}, ${admin.id}::uuid, 'STEP_UP', 'HUMAN_TAKEOVER', ${payloadSha256({ p: 2 })}, now() + interval '60 seconds', now())`.execute(
          it$.db,
        ),
      ),
    ).toEqual({ code: '42501', message: 'CHALLENGE_INSERT_CONSUMED' });
  });

  it('FAILING CONTROL: UPDATE ... SET consumed_at is 42501 permission denied (no UPDATE privilege), and so is a direct call of fn_advance_credential_counter', async () => {
    const stored = await storeStepUp(it$, admin, 'HUMAN_TAKEOVER');
    const update = await refusal(
      sql`UPDATE ops.admin_webauthn_challenge SET consumed_at = now() WHERE challenge_sha256 = ${stored.sha}`.execute(
        it$.db,
      ),
    );
    expect(update.code).toBe('42501');
    expect(update.message).toMatch(/permission denied/);
    expect(consumedAt(stored.sha)).toBe('NULL');
    const advance = await refusal(
      sql`SELECT ops.fn_advance_credential_counter(${admin.auth.credentialId}, ${admin.auth.signCount + 5}::bigint)`.execute(
        it$.db,
      ),
    );
    expect(advance.code).toBe('42501');
    expect(advance.message).toMatch(/permission denied/);
  });

  it('FAILING CONTROL: a second consume is CHALLENGE_NOT_LIVE (mapped to CHALLENGE_UNKNOWN_OR_SPENT); the first assertion row is the only one', async () => {
    const stored = await storeStepUp(it$, admin, 'HUMAN_TAKEOVER');
    const first = assertionOf(admin, stored.challenge);
    await rawConsume({ sha: stored.sha, who: admin, assertion: first.assertion, count: first.signCount });
    const second = assertionOf(admin, stored.challenge);
    expect(
      await refusal(
        rawConsume({ sha: stored.sha, who: admin, assertion: second.assertion, count: second.signCount }),
      ),
    ).toEqual({ code: '42501', message: 'CHALLENGE_NOT_LIVE' });
    // through the store: the same refusal, as a value, and the transaction stays usable
    const mapped = await it$.store.atomically((tx) => consumeIn(tx, admin, stored));
    expect(mapped).toEqual({ consumed: false, refusal: 'CHALLENGE_UNKNOWN_OR_SPENT' });
    expect(assertionRows(stored.sha)).toBe(1);
  });

  it('FAILING CONTROL: consuming as the wrong admin is CHALLENGE_ADMIN_MISMATCH (-> CHALLENGE_NOT_BOUND_TO_ACTION)', async () => {
    const other = await it$.admin('OPS_MANAGER');
    const stored = await storeStepUp(it$, admin, 'HUMAN_TAKEOVER');
    const made = assertionOf(other, stored.challenge);
    expect(
      await refusal(
        rawConsume({ sha: stored.sha, who: other, assertion: made.assertion, count: made.signCount }),
      ),
    ).toEqual({ code: '42501', message: 'CHALLENGE_ADMIN_MISMATCH' });
    expect(await it$.store.atomically((tx) => consumeIn(tx, other, stored))).toEqual({
      consumed: false,
      refusal: 'CHALLENGE_NOT_BOUND_TO_ACTION',
    });
    expect(consumedAt(stored.sha)).toBe('NULL');
  });

  it('FAILING CONTROL: a REVOKED credential, and a SUSPENDED admin, are CREDENTIAL_NOT_USABLE; nothing is consumed', async () => {
    const revoked = await it$.admin('OPS_MANAGER');
    const stored = await storeStepUp(it$, revoked, 'HUMAN_TAKEOVER');
    await it$.enrollment.revokeCredential(revoked.auth.credentialIdB64u, 'it revoke');
    const made = assertionOf(revoked, stored.challenge);
    expect(
      await refusal(
        rawConsume({ sha: stored.sha, who: revoked, assertion: made.assertion, count: made.signCount }),
      ),
    ).toEqual({ code: '42501', message: 'CREDENTIAL_NOT_USABLE' });
    const suspended = await it$.admin('OPS_MANAGER');
    const s2 = await storeStepUp(it$, suspended, 'HUMAN_TAKEOVER');
    await it$.enrollment.suspend(suspended.email, 'it suspend');
    expect(await it$.store.atomically((tx) => consumeIn(tx, suspended, s2))).toEqual({
      consumed: false,
      refusal: 'CREDENTIAL_NOT_USABLE',
    });
    expect(consumedAt(stored.sha)).toBe('NULL');
    expect(consumedAt(s2.sha)).toBe('NULL');
  });

  it('FAILING CONTROL: a capability revoked between the options and the consume is STEP_UP_CAPABILITY_NOT_GRANTED (-> CAPABILITY_NOT_GRANTED); restoring it lets the very same kind of step-up through', async () => {
    const ops = await it$.admin('OPS_MANAGER');
    const stored = await storeStepUp(it$, ops, 'OPS_MAIL_RESEND');
    asMigrator(
      `UPDATE ops.role_permission SET roles = ARRAY['SUPER_ADMIN'], version = version + 1, updated_by_admin_id = '${admin.id}' WHERE capability = 'OPS_MAIL_RESEND'`,
    );
    try {
      const made = assertionOf(ops, stored.challenge);
      expect(
        await refusal(
          rawConsume({ sha: stored.sha, who: ops, assertion: made.assertion, count: made.signCount }),
        ),
      ).toEqual({ code: '42501', message: 'STEP_UP_CAPABILITY_NOT_GRANTED' });
      expect(await it$.store.atomically((tx) => consumeIn(tx, ops, stored))).toEqual({
        consumed: false,
        refusal: 'CAPABILITY_NOT_GRANTED',
      });
    } finally {
      asMigrator(
        `UPDATE ops.role_permission SET roles = default_roles, version = version + 1, updated_by_admin_id = '${admin.id}' WHERE capability = 'OPS_MAIL_RESEND'`,
      );
    }
    const again = await storeStepUp(it$, ops, 'OPS_MAIL_RESEND');
    expect((await it$.store.atomically((tx) => consumeIn(tx, ops, again))).consumed).toBe(true);
  });

  it('FAILING CONTROL: a clientDataJSON that carries ANOTHER challenge is WEBAUTHN_CHALLENGE_UNBOUND; the store reports ASSERTION_INVALID plus the disagreement code', async () => {
    const stored = await storeStepUp(it$, admin, 'HUMAN_TAKEOVER');
    const other = assertionOf(admin, randomBytes(32)); // signed over a different challenge
    expect(
      await refusal(
        rawConsume({ sha: stored.sha, who: admin, assertion: other.assertion, count: other.signCount }),
      ),
    ).toEqual({ code: '42501', message: 'WEBAUTHN_CHALLENGE_UNBOUND' });
    expect(
      await it$.store.atomically((tx) =>
        consumeIn(tx, admin, stored, { assertion: other.assertion, signCount: other.signCount }),
      ),
    ).toEqual({
      consumed: false,
      refusal: 'ASSERTION_INVALID',
      dbDisagreement: 'WEBAUTHN_CHALLENGE_UNBOUND',
    });
    expect(consumedAt(stored.sha)).toBe('NULL');
  });

  it('FAILING CONTROL: clientDataJSON of type webauthn.create, and one that is not JSON, are refused (UNBOUND / CLIENT_DATA_INVALID)', async () => {
    const stored = await storeStepUp(it$, admin, 'HUMAN_TAKEOVER');
    const made = assertionOf(admin, stored.challenge);
    const cd = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: stored.challenge.toString('base64url'),
        origin: 'x',
      }),
    );
    const create = {
      ...made.assertion,
      response: { ...made.assertion.response, clientDataJSON: cd.toString('base64url') },
    };
    expect(
      (await refusal(rawConsume({ sha: stored.sha, who: admin, assertion: create, count: made.signCount })))
        .message,
    ).toBe('WEBAUTHN_CHALLENGE_UNBOUND');
    const junk = {
      ...made.assertion,
      response: {
        ...made.assertion.response,
        clientDataJSON: Buffer.from('not json at all, not json at all!!').toString('base64url'),
      },
    };
    expect(
      (await refusal(rawConsume({ sha: stored.sha, who: admin, assertion: junk, count: made.signCount })))
        .message,
    ).toBe('WEBAUTHN_CLIENT_DATA_INVALID');
  });

  it('FAILING CONTROL: the UV bit clear is WEBAUTHN_AUTHENTICATOR_DATA_INVALID, and so is a counter in authenticatorData that is not the one advanced', async () => {
    const noUv = await it$.admin('OPS_MANAGER');
    noUv.auth.userVerified = false; // enrolled with UV (registration demands it); the key then proves presence only
    const stored = await storeStepUp(it$, noUv, 'HUMAN_TAKEOVER');
    const made = assertionOf(noUv, stored.challenge);
    expect(
      await refusal(
        rawConsume({ sha: stored.sha, who: noUv, assertion: made.assertion, count: made.signCount }),
      ),
    ).toEqual({ code: '42501', message: 'WEBAUTHN_AUTHENTICATOR_DATA_INVALID' });
    const ok = await storeStepUp(it$, admin, 'HUMAN_TAKEOVER');
    const good = assertionOf(admin, ok.challenge);
    expect(
      (
        await refusal(
          rawConsume({ sha: ok.sha, who: admin, assertion: good.assertion, count: good.signCount + 1 }),
        )
      ).message,
    ).toBe('WEBAUTHN_AUTHENTICATOR_DATA_INVALID');
    // CONTROL (must pass): the same challenge with the matching counter goes through
    expect(
      (await rawConsume({ sha: ok.sha, who: admin, assertion: good.assertion, count: good.signCount }))
        .rows[0]?.role,
    ).toBe('OPS_MANAGER');
  });

  it('FAILING CONTROL: a counter rollback is WEBAUTHN_COUNTER_REJECTED (-> COUNTER_REJECTED) and consumes nothing', async () => {
    const auth = new SoftAuthenticator({ signCount: 10 });
    const who = await it$.admin('OPS_MANAGER', auth);
    const first = await storeStepUp(it$, who, 'HUMAN_TAKEOVER');
    expect((await it$.store.atomically((tx) => consumeIn(tx, who, first))).consumed).toBe(true); // counter 11
    auth.setSignCount(3);
    const stored = await storeStepUp(it$, who, 'HUMAN_TAKEOVER');
    expect(await it$.store.atomically((tx) => consumeIn(tx, who, stored))).toEqual({
      consumed: false,
      refusal: 'COUNTER_REJECTED',
    });
    expect(consumedAt(stored.sha)).toBe('NULL');
  });

  it('FAILING CONTROL: purging the consumed challenge row (after its 30 days, not before), re-INSERT of the same hash and a second consume is 23505 on the assertion key (replay after a purge); the counter does not move', async () => {
    const who = await it$.admin('OPS_MANAGER');
    const stored = await storeStepUp(it$, who, 'HUMAN_TAKEOVER');
    expect((await it$.store.atomically((tx) => consumeIn(tx, who, stored))).consumed).toBe(true);
    const purge = () =>
      sql`DELETE FROM ops.admin_webauthn_challenge WHERE challenge_sha256 = ${stored.sha}`.execute(it$.db);
    expect(await refusal(purge())).toMatchObject({ code: '42501', message: 'CHALLENGE_DELETE_FORBIDDEN' });
    adminSql(
      `SET LOCAL session_replication_role = replica; UPDATE ops.admin_webauthn_challenge SET consumed_at = now() - interval '31 days' WHERE challenge_sha256 = '${stored.sha}'`,
    );
    await purge();
    await it$.store.insertChallenge({
      challengeSha256: stored.sha,
      adminId: who.id,
      purpose: 'STEP_UP',
      actionType: 'HUMAN_TAKEOVER',
      payloadSha256: payloadSha256({ replay: true }),
      ttlSeconds: 60,
    });
    const counter = (): string =>
      adminSql(
        `SELECT sign_count FROM ops.admin_credential_counter WHERE credential_id = decode('${who.auth.credentialId.toString('hex')}', 'hex')`,
      );
    const before = counter();
    const made = assertionOf(who, stored.challenge);
    expect(
      await refusal(rawConsume({ sha: stored.sha, who, assertion: made.assertion, count: made.signCount })),
    ).toMatchObject({ code: '23505' });
    expect(counter()).toBe(before);
    const mapped = await it$.store.atomically((tx) => consumeIn(tx, who, stored));
    expect(mapped).toEqual({ consumed: false, refusal: 'CHALLENGE_UNKNOWN_OR_SPENT' });
  });

  it('FAILING CONTROL: ANY role (the migrator included) cannot move a consumed challenge or change another column of it; the migrator may still insert a fixture row', async () => {
    const stored = await storeStepUp(it$, admin, 'HUMAN_TAKEOVER');
    expect(() =>
      asMigrator(
        `UPDATE ops.admin_webauthn_challenge SET action_type = 'FLAG_SET' WHERE challenge_sha256 = '${stored.sha}'`,
      ),
    ).toThrow(/CHALLENGE_CONSUME_INVALID/);
    expect(() =>
      asMigrator(
        `UPDATE ops.admin_webauthn_challenge SET consumed_at = now() - interval '1 hour' WHERE challenge_sha256 = '${stored.sha}'`,
      ),
    ).toThrow(/CHALLENGE_CONSUME_INVALID/);
    const made = assertionOf(admin, stored.challenge);
    await rawConsume({ sha: stored.sha, who: admin, assertion: made.assertion, count: made.signCount });
    expect(() =>
      asMigrator(
        `UPDATE ops.admin_webauthn_challenge SET consumed_at = now() WHERE challenge_sha256 = '${stored.sha}'`,
      ),
    ).toThrow(/CHALLENGE_ALREADY_CONSUMED/);
    const fixture = sha256Hex(randomBytes(32));
    asMigrator(
      `INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
       VALUES ('${fixture}', '${admin.id}', 'STEP_UP', 'HUMAN_TAKEOVER', repeat('b', 64), now() + interval '60 seconds', now())`,
    );
    expect(consumedAt(fixture)).not.toBe('NULL');
  });

  it('the assertion table is append-only: no UPDATE, DELETE or TRUNCATE (not even the superuser), and the ops-api login holds no privilege to write it', async () => {
    const stored = await storeStepUp(it$, admin, 'HUMAN_TAKEOVER');
    const made = assertionOf(admin, stored.challenge);
    await rawConsume({ sha: stored.sha, who: admin, assertion: made.assertion, count: made.signCount });
    for (const statement of [
      `UPDATE ops.admin_webauthn_assertion SET signature = signature WHERE challenge_sha256 = '${stored.sha}'`,
      `DELETE FROM ops.admin_webauthn_assertion WHERE challenge_sha256 = '${stored.sha}'`,
      'TRUNCATE ops.admin_webauthn_assertion',
    ])
      expect(() => adminSql(statement)).toThrow(/ADMIN_AUDIT_LOG_APPEND_ONLY/);
    expect(
      (
        await refusal(
          sql`DELETE FROM ops.admin_webauthn_assertion WHERE challenge_sha256 = ${stored.sha}`.execute(
            it$.db,
          ),
        )
      ).code,
    ).toBe('42501');
    expect(
      (
        await refusal(
          sql`INSERT INTO ops.admin_webauthn_assertion (challenge_sha256, purpose, admin_user_id, credential_id, asserted_sign_count, client_data_json, authenticator_data, signature)
        VALUES (${sha256Hex(randomBytes(8))}, 'LOGIN', ${admin.id}::uuid, ${randomBytes(8)}, 1, ${randomBytes(40)}, ${randomBytes(40)}, ${randomBytes(16)})`.execute(
            it$.db,
          ),
        )
      ).code,
    ).toBe('42501');
  });

  it('[R-STEPUP-1] a well-formed but UNSIGNED assertion with counter + 1: the database checks structure, not the signature (PostgreSQL has no ES256), so since 0041 it takes it only on the word of the core; what the core has not passed is STEP_UP_NOT_VERIFIED and consumes nothing', async () => {
    const who = await it$.admin('OPS_MANAGER');
    const stored = await storeStepUp(it$, who, 'HUMAN_TAKEOVER');
    const real = assertionOf(who, stored.challenge);
    const forged: WebAuthnAssertion = {
      ...real.assertion,
      response: { ...real.assertion.response, signature: randomBytes(64).toString('base64url') },
    };
    expect(
      await refusal(
        rawConsume({ sha: stored.sha, who, assertion: forged, count: real.signCount, unverified: true }),
      ),
    ).toEqual({ code: '42501', message: 'STEP_UP_NOT_VERIFIED' });
    expect(consumedAt(stored.sha)).toBe('NULL');
    expect(assertionRows(stored.sha)).toBe(0);
    // a core that had passed it by mistake: consumed, with the assertion row the auditor re-verifies (the detective control stays)
    const out = await rawConsume({ sha: stored.sha, who, assertion: forged, count: real.signCount });
    expect(out.rows[0]?.role).toBe('OPS_MANAGER');
    expect(assertionRows(stored.sha)).toBe(1);
    expect(
      adminSql(
        `SELECT encode(signature, 'base64') <> '${Buffer.from(real.assertion.response.signature, 'base64url').toString('base64')}' FROM ops.admin_webauthn_assertion WHERE challenge_sha256 = '${stored.sha}'`,
      ),
    ).toBe('t');
    // the honest authenticator now reports the counter the forger took: its next consume is a rollback
    const next = await storeStepUp(it$, who, 'HUMAN_TAKEOVER');
    who.auth.setSignCount(real.signCount - 1); // as if the forged advance had been seen only by the database
    expect(await it$.store.atomically((tx) => consumeIn(tx, who, next))).toEqual({
      consumed: false,
      refusal: 'COUNTER_REJECTED',
    });
  });

  describe('through the runner: a refused consumption is a refused step-up, and a DB refusal of an assertion the verifier accepted is a P1 event', () => {
    /** A verifier that accepts everything: the DB is then the only judge of structure. */
    const acceptAll: WebAuthnVerifierPort = {
      authenticationOptions: (input) =>
        Promise.resolve({
          challenge: Buffer.from(input.challenge).toString('base64url'),
          rpId: input.rpId,
          timeout: 60_000,
          userVerification: 'required',
          allowCredentials: [],
        }),
      registrationOptions: () => Promise.reject(new Error('not used')),
      verifyRegistration: () => Promise.reject(new Error('not used')),
      verifyAuthentication: (input) =>
        Promise.resolve({ verified: true, newSignCount: input.credential.signCount + 1 }),
    };

    /** The core passed what was submitted; the refusal under test comes after that. */
    const passedByCore = (): AdminStore =>
      Object.assign(Object.create(it$.store) as AdminStore, {
        submitStepUp: (s: Parameters<AdminStore['submitStepUp']>[0]) => {
          passByCore(s.challengeSha256, s.credentialIdB64u, s.assertion);
          return Promise.resolve(true);
        },
      });

    it('UV clear -> StepUpRefused (403 STEP_UP_REQUIRED), the transaction rolls back, and the events are STEP_UP_REFUSED ASSERTION_INVALID + STEP_UP_DB_TS_DISAGREE WEBAUTHN_AUTHENTICATOR_DATA_INVALID; a good assertion through the same runner passes', async () => {
      const noUv = await it$.admin('OPS_MANAGER');
      noUv.auth.userVerified = false;
      const events: SecurityEvent[] = [];
      const runner = new AdminActionRunner({
        store: passedByCore(),
        verifier: acceptAll,
        rateLimit: allowAllLimiter,
        events: { record: (e) => void events.push(e) },
        ids: testIds(),
        rpId: 'ops.it.example.eu',
        origin: 'https://ops.it.example.eu',
        ipHmac: () => 'h'.repeat(64),
      });
      const payload = { probe: randomUUID() };
      const principal = (who: TestAdmin) => ({
        adminId: who.id,
        role: who.role,
        sessionId: randomUUID(),
        capabilities: new Set(['HUMAN_TAKEOVER']),
      });
      const route = { stepUp: { action: 'HUMAN_TAKEOVER', targets: [] } } as const;
      const stored = await storeStepUp(it$, noUv, 'HUMAN_TAKEOVER', payload);
      const made = assertionOf(noUv, stored.challenge);
      let worked = false;
      await expect(
        runner.run(
          await runner.admit(principal(noUv)),
          principal(noUv),
          route,
          { ip: undefined, pathParams: {} },
          { payload, assertion: made.assertion },
          () => {
            worked = true;
            return Promise.resolve({
              result: 1,
              audit: { action: 'X_TEST', targetType: 'T_TEST', targetId: randomUUID(), reason: 'probe' },
            });
          },
        ),
      ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
      expect(worked).toBe(false);
      expect(events).toEqual([
        { kind: 'STEP_UP_REFUSED', reason: 'ASSERTION_INVALID', action: 'HUMAN_TAKEOVER' },
        {
          kind: 'STEP_UP_DB_TS_DISAGREE',
          action: 'HUMAN_TAKEOVER',
          code: 'WEBAUTHN_AUTHENTICATOR_DATA_INVALID',
        },
      ]);
      expect(consumedAt(stored.sha)).toBe('NULL');
    });
  });
});
