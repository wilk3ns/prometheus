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
} from './support/core-it.js';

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

  it('DELETE /api/v1/account needs { confirm: true }, then cascades everything and kills JWT + refresh (401)', async () => {
    const s = await completedAccount(h, 'u2');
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
    await db
      .updateTable('intake.intake_session')
      .set({ provider_conversation_id: `conv-${tag}` })
      .where('id', '=', sessionId)
      .execute();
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
    // U-2 cleanup hook deleted the vendor conversation before the cascade
    expect(h.runtime.adapters.voiceFake.deletes).toContain(`conv-${tag}`);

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
    expect((await call(h, 'GET', '/api/v1/auth/sessions', { token: s.accessToken })).status).toBe(401);
    expect(
      (await call(h, 'POST', '/api/v1/auth/refresh', { body: { refresh_token: s.refreshToken } })).status,
    ).toBe(401);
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
