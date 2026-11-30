import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { connectAs, pgErrorCode, type Database } from '@prometheus/db';
import { itConnection } from '../../../packages/db/test/it-env.js';
import {
  call,
  completedAccount,
  openHarness,
  signInOidc,
  uniqueEmail,
  voiceSessionBody,
  type Harness,
  completionBody,
  minorAck,
  signInEmail,
} from './support/core-it.js';
import { signPostCall } from '@prometheus/infra-adapters/elevenlabs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const secret = (name: string): string =>
  readFileSync(join(process.env['SECRETS_DIR'] ?? '', name), 'utf8').trimEnd();

/**
 * [T3-G7] U-2 cascading account deletion + S1 trigger hardening: no session GUC can open the consent history or
 * the completed-profile fields; only the SECURITY DEFINER `identity.delete_account_cascade` (via the migrator-owned
 * `identity.privileged_op_guard`) can delete, and it cascades through every applicant-owned table.
 */
describe('[T3-G7][S1] account-delete: privileged_op_guard hardening and the U-2 cascade', () => {
  let h: Harness;
  let writer: Database;
  const tag = randomUUID().slice(0, 6);
  const uni = `del${tag}`;
  const specId = randomUUID();

  beforeAll(async () => {
    h = await openHarness();
    writer = await connectAs('wiki_writer', itConnection('wiki_writer'));
    const city = `PL-DEL${tag.toUpperCase()}`;
    await writer
      .insertInto('wiki.city_profile')
      .values({
        id: city,
        country_iso2: 'PL',
        city_name_en: 'D',
        attributes_json: '{}',
        verification_depth: 'BASELINE',
      })
      .execute();
    await writer
      .insertInto('wiki.university')
      .values({
        id: uni,
        name_en: 'Delete IT Uni',
        country_iso2: 'PL',
        city_id: city,
        institution_type: 'PUBLIC',
        official_domain: 'pw.edu.pl',
        primary_portal_type: 'IRK',
        pricing_tier_code: 'T2',
        credit_card_accepted: true,
        general_rules_json: '{}',
        verification_depth: 'BASELINE',
      })
      .execute();
    await writer
      .insertInto('wiki.program')
      .values({
        id: `${uni}:bsc`,
        university_id: uni,
        name_en: 'Delete BSc',
        degree_level: 'BACHELOR',
        field_code: 'X',
        instruction_language: 'en',
        duration_semesters: 7,
        official_program_url: 'https://www.pw.edu.pl/',
      })
      .execute();
    await writer
      .insertInto('wiki.program_season_spec')
      .values({
        id: specId,
        program_id: `${uni}:bsc`,
        admission_season: '2027-FALL',
        wiki_status: 'ACTIVE',
        verification_depth: 'BASELINE',
        tuition_annual_eur: 4000,
        accepted_prior_fields_json: JSON.stringify({ exact: [], adjacent: [] }),
        predicted_grades_accepted: true,
        min_english_requirements_json: JSON.stringify({
          min_cefr: 'B2',
          accepted_tests: [],
          rejected_tests: [],
          other_accepted: [],
        }),
        app_window_close_at: '2027-07-15T21:59:00Z',
        program_requirements_json: '{}',
      })
      .execute();
  });
  afterAll(async () => {
    await h?.close();
    await writer?.destroy();
  });

  const expectCode = async (code: string, work: () => Promise<unknown>) => {
    try {
      await work();
      expect.unreachable(`expected SQLSTATE ${code}`);
    } catch (error) {
      expect(pgErrorCode(error)).toBe(code);
    }
  };

  it('app_core: direct UPDATE/DELETE of consent_record, DELETE of applicant and any guard access fail 42501', async () => {
    const s = await completedAccount(h, 's1');
    const db = h.runtime.db;
    await expectCode('42501', () =>
      db
        .updateTable('identity.consent_record')
        .set({ granted: false })
        .where('applicant_id', '=', s.applicantId)
        .execute(),
    );
    await expectCode('42501', () =>
      db.deleteFrom('identity.consent_record').where('applicant_id', '=', s.applicantId).execute(),
    );
    await expectCode('42501', () =>
      db.deleteFrom('identity.applicant').where('id', '=', s.applicantId).execute(),
    );
    await expectCode('42501', () => sql`SELECT * FROM identity.privileged_op_guard`.execute(db));
    await expectCode('42501', () =>
      sql`INSERT INTO identity.privileged_op_guard (op, target_id) VALUES ('DELETE_ACCOUNT', ${s.applicantId}::uuid)`.execute(
        db,
      ),
    );
    await expectCode('42501', () => sql`TRUNCATE identity.consent_record`.execute(db));
    // completed fields stay immutable for app_core (23514), with zero GUC bypass
    await expectCode('23514', () =>
      db
        .updateTable('identity.applicant')
        .set({ dob: '1990-01-01' })
        .where('id', '=', s.applicantId)
        .execute(),
    );
  });

  it('[S1] spoofed session GUCs (the removed T3-draft bypasses) open nothing: 42501 / 23514 still', async () => {
    const s = await completedAccount(h, 'guc');
    const consents = async () =>
      Number(
        (
          await h.runtime.db
            .selectFrom('identity.consent_record')
            .select((eb) => eb.fn.countAll<string>().as('n'))
            .where('applicant_id', '=', s.applicantId)
            .executeTakeFirstOrThrow()
        ).n,
      );
    const before = await consents();
    await expectCode('42501', () =>
      h.runtime.db.transaction().execute(async (trx) => {
        await sql`SET LOCAL identity.account_delete_ctx = 'on'`.execute(trx);
        await trx.deleteFrom('identity.consent_record').where('applicant_id', '=', s.applicantId).execute();
      }),
    );
    await expectCode('42501', () =>
      h.runtime.db.transaction().execute(async (trx) => {
        await sql`SELECT set_config('identity.account_delete_ctx', 'on', true)`.execute(trx);
        await trx.deleteFrom('identity.applicant').where('id', '=', s.applicantId).execute();
      }),
    );
    await expectCode('23514', () =>
      h.runtime.db.transaction().execute(async (trx) => {
        await sql`SET LOCAL identity.ops_correction = 'on'`.execute(trx);
        await trx
          .updateTable('identity.applicant')
          .set({ citizenship_country: 'TR' })
          .where('id', '=', s.applicantId)
          .execute();
      }),
    );
    expect(await consents()).toBe(before);
  });

  it('[HIGH-1] search_path / operator shadowing from dbos_core (the review probe) no longer bypasses the triggers', async () => {
    const uz = await completedAccount(h, 'probeuz', { citizenship_country: 'UZ' });
    const open = await signInOidc(h, 'GOOGLE', `probe-${randomUUID()}`, uniqueEmail('probe'));
    // all inside one rolled-back transaction, exactly like the reviewer's probe (app_core owns dbos_core)
    let stored: { store_audio: boolean; voice_agent_profile: string } | undefined;
    let gateCode: string | undefined;
    try {
      await h.runtime.db.transaction().execute(async (trx) => {
        await sql`CREATE FUNCTION dbos_core.always_false(bpchar, bpchar) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT false'`.execute(
          trx,
        );
        await sql`CREATE FUNCTION dbos_core.always_true(uuid, uuid) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true'`.execute(
          trx,
        );
        await sql`CREATE OPERATOR dbos_core.= (LEFTARG = bpchar, RIGHTARG = bpchar, FUNCTION = dbos_core.always_false)`.execute(
          trx,
        );
        await sql`CREATE OPERATOR dbos_core.= (LEFTARG = uuid, RIGHTARG = uuid, FUNCTION = dbos_core.always_true)`.execute(
          trx,
        );
        await sql`SELECT set_config('search_path', 'dbos_core, pg_catalog, public', true)`.execute(trx);
        const id = randomUUID();
        await sql`INSERT INTO intake.intake_session (id, applicant_id, modality, language, disclosure_ack_at, store_audio, voice_agent_profile)
                  VALUES (${id}::uuid, ${uz.applicantId}::uuid, 'HYBRID', 'ru', now(), true, 'QA_AUDIO_30D')`.execute(
          trx,
        );
        stored = (
          await sql<{ store_audio: boolean; voice_agent_profile: string }>`
            SELECT store_audio, voice_agent_profile FROM intake.intake_session WHERE id OPERATOR(pg_catalog.=) ${id}::uuid`.execute(
            trx,
          )
        ).rows[0];
        await sql`SAVEPOINT gate`.execute(trx);
        try {
          await sql`INSERT INTO intake.intake_session (id, applicant_id, modality, language)
                    VALUES (${randomUUID()}::uuid, ${open.applicantId}::uuid, 'TEXT_CHAT', 'en')`.execute(
            trx,
          );
        } catch (error) {
          gateCode = pgErrorCode(error);
          await sql`ROLLBACK TO SAVEPOINT gate`.execute(trx);
        }
        throw new Error('rollback the probe');
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'rollback the probe') throw error;
    }
    expect(stored).toEqual({ store_audio: false, voice_agent_profile: 'NO_AUDIO' }); // UZ coercion holds
    expect(gateCode).toBe('23514'); // the profile-gate backstop holds
  });

  it('[MEDIUM-1] app_core cannot call ops_correct_applicant_profile (42501) nor rewrite the bound minor-notice hash', async () => {
    const minor = await completedAccount(h, 'opsminor', { dob: '2010-01-01', minor_notice_ack: minorAck() });
    await expectCode('42501', () =>
      sql`SELECT identity.ops_correct_applicant_profile(${minor.applicantId}::uuid, '1990-01-01'::date, 'AZ', 'AZ', NULL, NULL)`.execute(
        h.runtime.db,
      ),
    );
    await expectCode('23514', () =>
      h.runtime.db
        .updateTable('identity.applicant')
        .set({ minor_notice_copy_sha256: 'f'.repeat(64) })
        .where('id', '=', minor.applicantId)
        .execute(),
    );
    const row = await h.runtime.db
      .selectFrom('identity.applicant')
      .select(['dob', 'minor_notice_ack_at'])
      .where('id', '=', minor.applicantId)
      .executeTakeFirstOrThrow();
    expect(row.dob).toBe('2010-01-01');
    expect(row.minor_notice_ack_at).not.toBeNull();
  });

  it('DELETE /api/v1/account needs { confirm: true }, then cascades everything and kills JWT + refresh (401)', async () => {
    const email = uniqueEmail('u2');
    const s = await signInEmail(h, email);
    const completed = await call(h, 'PUT', '/api/v1/profile/completion', {
      token: s.accessToken,
      body: completionBody(),
    });
    expect(completed.status).toBe(200);
    const db = h.runtime.db;
    // give the account data in every schema: voice session + slot, slots, idempotency record, a persisted match
    await db
      .updateTable('intake.voice_slot')
      .set({ released_at: sql`now()`, release_reason: 'OPS' })
      .where('released_at', 'is', null)
      .execute();
    const started = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: true,
      body: voiceSessionBody(),
    });
    expect(started.status).toBe(201);
    const sessionId = String(started.body['session_id']);
    // a real (fake-vendor) call ending in a short drop, so WF-11 runs and dbos_core holds its checkpoints ...
    const fake = h.runtime.adapters.voiceFake;
    const firstConversation = fake.connect(String(started.body['conversation_token']), 20);
    const raw = JSON.stringify({
      type: 'post_call_transcription',
      data: { conversation_id: firstConversation, status: 'done', metadata: { call_duration_secs: 20 } },
    });
    const post = await call(h, 'POST', '/api/v1/webhooks/elevenlabs/post-call', {
      rawBody: raw,
      headers: {
        'content-type': 'application/json',
        'elevenlabs-signature': signPostCall(
          secret('voice_webhook_hmac_secret'),
          raw,
          Math.floor(Date.now() / 1000),
        ),
      },
    });
    expect(post.body).toMatchObject({ applied: true, vendorDeleted: true });
    // ... then the retry call whose conversation is never bound (only the vendor knows it)
    const retry = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: true,
      body: voiceSessionBody(),
    });
    expect(retry.status).toBe(201);
    const unboundConversation = fake.connect(String(retry.body['conversation_token']), 60);
    const patch = await call(h, 'PATCH', `/api/v1/intake/sessions/${sessionId}/slots`, {
      token: s.accessToken,
      body: { slots: [{ key: 'annual_budget_eur', value: 3000 }] },
    });
    expect(patch.status).toBe(200);
    await db
      .insertInto('matching.eligibility_match')
      .values({
        id: randomUUID(),
        applicant_id: s.applicantId,
        program_season_spec_id: specId,
        profile_version: 1,
        fit_tier: 'REACH',
        match_score: 10,
      })
      .execute();

    expect((await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: {} })).status).toBe(400);
    expect(
      (await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: false } })).status,
    ).toBe(400);
    const del = await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } });
    expect(del.status).toBe(204);
    expect(del.headers.get('set-cookie')).toMatch(/prom_rt=;/);
    // LOW-4 / V1: the vendor purge was queued durably before the cascade; it finds the unbound conversation by its
    // server-side correlation and deletes it (the account deletion itself never waited on the vendor)
    for (let i = 0; i < 100 && !fake.deletes.includes(unboundConversation); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(fake.deletes).toContain(unboundConversation);
    expect((await fake.getConversationFacts(unboundConversation)).found).toBe(false);

    const { rows } = await sql<Record<string, string>>`
      SELECT
        (SELECT count(*) FROM identity.applicant WHERE id = ${s.applicantId}::uuid) AS applicant,
        (SELECT count(*) FROM identity.consent_record WHERE applicant_id = ${s.applicantId}::uuid) AS consents,
        (SELECT count(*) FROM identity.auth_session WHERE applicant_id = ${s.applicantId}::uuid) AS sessions,
        (SELECT count(*) FROM identity.idempotency_record WHERE applicant_id = ${s.applicantId}::uuid) AS idem,
        (SELECT count(*) FROM intake.intake_session WHERE applicant_id = ${s.applicantId}::uuid) AS intake_sessions,
        (SELECT count(*) FROM intake.voice_slot WHERE applicant_id = ${s.applicantId}::uuid) AS slots,
        (SELECT count(*) FROM intake.voice_quota WHERE applicant_id = ${s.applicantId}::uuid) AS quota,
        (SELECT count(*) FROM intake.slot_value WHERE applicant_id = ${s.applicantId}::uuid) AS slot_values,
        (SELECT count(*) FROM intake.academic_profile WHERE applicant_id = ${s.applicantId}::uuid) AS profiles,
        (SELECT count(*) FROM matching.eligibility_match WHERE applicant_id = ${s.applicantId}::uuid) AS matches`.execute(
      db,
    );
    expect(Object.values(rows[0] ?? {}).map(Number)).toEqual(Array(10).fill(0));
    // HIGH-4: no residue of the applicant id or the email in ANY readable table, dbos_core included
    const tables = await sql<{ schema: string; name: string }>`
      SELECT table_schema AS schema, table_name AS name FROM information_schema.tables
       WHERE table_type = 'BASE TABLE'
         AND table_schema IN ('identity', 'intake', 'matching', 'econ', 'dbos_core')
         AND has_table_privilege(quote_ident(table_schema) || '.' || quote_ident(table_name), 'SELECT')`.execute(
      db,
    );
    expect(tables.rows.length).toBeGreaterThan(15);
    const residue: string[] = [];
    for (const t of tables.rows) {
      for (const needle of [s.applicantId, email]) {
        const { rows: hits } = await sql<{ n: string }>`
          SELECT count(*) AS n FROM ${sql.table(`${t.schema}.${t.name}`)} AS x
           WHERE strpos(lower(row_to_json(x)::text), lower(${needle})) > 0`.execute(db);
        if (Number(hits[0]?.n) > 0)
          residue.push(`${t.schema}.${t.name} <- ${needle === email ? 'email' : 'id'}`);
      }
    }
    expect(residue).toEqual([]);
    expect((await call(h, 'GET', '/api/v1/auth/sessions', { token: s.accessToken })).status).toBe(401);
    expect(
      (await call(h, 'POST', '/api/v1/auth/refresh', { body: { refresh_token: s.refreshToken } })).status,
    ).toBe(401);
  });

  it('[MEDIUM-6] a match whose programme leaves the matchable set is hidden and cannot be shortlisted', async () => {
    const s = await completedAccount(h, 'm6');
    const matchId = randomUUID();
    await h.runtime.db
      .insertInto('intake.academic_profile')
      .values({
        applicant_id: s.applicantId,
        diploma_country: 'AZ',
        diploma_type: 'CIS_11YR_ATTESTAT',
        years_of_schooling: 11,
        diploma_status: 'ISSUED',
        prior_instruction_language: 'az',
        prior_field_code: 'STEM_QRUP_1',
        gpa_normalized_100: '85',
        target_degree: 'BACHELOR',
        target_season: '2027-FALL',
        annual_budget_eur: 9000,
        completeness_pct: 100,
      })
      .execute();
    await h.runtime.db
      .insertInto('matching.eligibility_match')
      .values({
        id: matchId,
        applicant_id: s.applicantId,
        program_season_spec_id: specId,
        profile_version: 1,
        fit_tier: 'CONDITIONAL',
        match_score: 50,
      })
      .execute();
    const visible = await call(h, 'GET', '/api/v1/matches', { token: s.accessToken });
    expect((visible.body['matches'] as unknown[]).length).toBe(1);
    await writer
      .updateTable('wiki.program_season_spec')
      .set({ wiki_status: 'ARCHIVED' })
      .where('id', '=', specId)
      .execute();
    try {
      const hidden = await call(h, 'GET', '/api/v1/matches', { token: s.accessToken });
      expect(hidden.body['matches']).toEqual([]);
      const shortlist = await call(h, 'POST', `/api/v1/matches/${matchId}/shortlist`, {
        token: s.accessToken,
        idem: true,
        body: { on: true },
      });
      expect(shortlist.status).toBe(404);
    } finally {
      await writer
        .updateTable('wiki.program_season_spec')
        .set({ wiki_status: 'ACTIVE' })
        .where('id', '=', specId)
        .execute();
    }
  });

  it('an incomplete account can self-delete immediately (exempt from the gate)', async () => {
    const s = await signInOidc(h, 'GOOGLE', `inc-${randomUUID()}`, uniqueEmail('inc'));
    expect(
      (await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } })).status,
    ).toBe(204);
    expect(
      await h.runtime.db
        .selectFrom('identity.applicant')
        .select('id')
        .where('id', '=', s.applicantId)
        .executeTakeFirst(),
    ).toBeUndefined();
  });
});
