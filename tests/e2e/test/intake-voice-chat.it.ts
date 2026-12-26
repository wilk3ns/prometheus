import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { loadCacheConfig, loadWikiCuratorConfig } from '@prometheus/config';
import { copySha256, renderCopy } from '@prometheus/copy';
import { signPostCall } from '@prometheus/infra-adapters/elevenlabs';
import {
  openWikiServices,
  type CuratorRuntime,
  type WikiServices,
} from '../../../apps/wiki-curator/src/bootstrap.js';
import { openRuntime } from '../../../apps/wiki-curator/src/composition/dev.js';
import { importGolden, readGoldenPlan } from '../../../apps/wiki-curator/src/curator/golden-importer.js';
import {
  call,
  completedAccount,
  minorAck,
  openHarness,
  voiceSessionBody,
  type Harness,
  type Session,
} from '../../../apps/core/test/support/core-it.js';
import { CHAT_SCENARIOS } from '../../../apps/core/test/support/intake-scenarios.js';
import { GOLDEN_FILES, goldenPath, seedAllowlist } from './support/golden.js';

/**
 * [T3-G6] ElevenLabs WF-11 (HMAC, slot release, quota, NO_AUDIO verify + delete, VOICE metering <= $0.79), the UZ
 * NO_AUDIO rule at service AND SQL-trigger level, USER_EDITED precedence over STT, and chat intake (RTE-intake.chat
 * replay) -> /complete -> persisted Golden PoliMi / WUT matches -> GET /matches + shortlist (foreign -> 404).
 */
const secret = (name: string): string =>
  readFileSync(join(process.env['SECRETS_DIR'] ?? '', name), 'utf8').replace(/\r?\n$/, '');

describe('[T3-G6] intake-voice-chat: WF-11, UZ NO_AUDIO, USER_EDITED precedence, chat -> persisted matches', () => {
  let curator: CuratorRuntime;
  let services: WikiServices;
  let h: Harness;

  beforeAll(async () => {
    curator = await openRuntime(loadWikiCuratorConfig(process.env));
    services = openWikiServices(curator, loadCacheConfig(process.env));
    const isAllowlisted = await seedAllowlist();
    for (const file of GOLDEN_FILES) {
      await importGolden(
        { ...services, clock: curator.clock, isAllowlisted },
        await readGoldenPlan(goldenPath(file)),
      );
    }
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
    await services?.close();
    await curator?.close();
  });

  const releaseAll = () =>
    h.runtime.db
      .updateTable('intake.voice_slot')
      .set({ released_at: sql`now()`, release_reason: 'OPS' })
      .where('released_at', 'is', null)
      .execute();

  const startVoice = async (s: Session, over: Record<string, unknown> = {}) => {
    await releaseAll();
    return call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: true,
      body: voiceSessionBody(over),
    });
  };

  it('[T4-G8][Q5] UZ citizenship or residence + store_audio=true is forced to NO_AUDIO; consents bind only the banner shown', async () => {
    const byCitizenship = await completedAccount(h, 'uzc', {
      citizenship_country: 'UZ',
      residence_country: 'AZ',
    });
    const byResidence = await completedAccount(h, 'uzr', {
      citizenship_country: 'AZ',
      residence_country: 'UZ',
    });
    for (const [s, banner] of [
      [byCitizenship, 'intake.voice.qa_audio_banner'],
      [byResidence, 'intake.voice.ai_banner'],
    ] as const) {
      const r = await startVoice(s, { store_audio: true, disclosure_copy_sha256: copySha256('en', banner) });
      expect(r.status).toBe(201);
      expect(r.body['voice_agent_profile']).toBe('NO_AUDIO');
      const row = await h.runtime.db
        .selectFrom('intake.intake_session')
        .select(['store_audio', 'voice_agent_profile', 'disclosure_copy_sha256'])
        .where('id', '=', String(r.body['session_id']))
        .executeTakeFirstOrThrow();
      // ENG-T4 Q5: never a copy hash the user did not see
      expect(row).toEqual({
        store_audio: false,
        voice_agent_profile: 'NO_AUDIO',
        disclosure_copy_sha256: copySha256('en', banner),
      });
      const consents = await h.runtime.db
        .selectFrom('identity.consent_record')
        .select(['consent_kind', 'granted', 'copy_key'])
        .where('applicant_id', '=', s.applicantId)
        .where('consent_kind', 'in', ['AI_VOICE_DISCLOSURE', 'VOICE_QA_AUDIO_30D'])
        .orderBy('consent_kind')
        .execute();
      expect(consents).toEqual([
        { consent_kind: 'AI_VOICE_DISCLOSURE', granted: true, copy_key: banner },
        ...(banner === 'intake.voice.qa_audio_banner'
          ? [{ consent_kind: 'VOICE_QA_AUDIO_30D', granted: false, copy_key: 'intake.voice.qa_audio_banner' }]
          : []),
      ]);
      expect(h.runtime.adapters.voiceFake.mints.at(-1)?.profile).toBe('NO_AUDIO');
    }
    // non-UZ: QA_AUDIO_30D needs the honest QA banner; the NO_AUDIO banner can never authorise recording
    const az = await completedAccount(h, 'qa');
    expect((await startVoice(az, { store_audio: true })).status).toBe(422);
    const qa = await startVoice(az, {
      store_audio: true,
      disclosure_copy_sha256: copySha256('en', 'intake.voice.qa_audio_banner'),
    });
    expect(qa.status).toBe(201);
    expect(qa.body['voice_agent_profile']).toBe('QA_AUDIO_30D');
  });

  it('UZ NO_AUDIO at the SQL trigger layer: direct INSERT / UPDATE asking for QA audio is coerced', async () => {
    const s = await completedAccount(h, 'uzsql', { citizenship_country: 'UZ' });
    const id = randomUUID();
    await h.runtime.db
      .insertInto('intake.intake_session')
      .values({
        id,
        applicant_id: s.applicantId,
        modality: 'HYBRID',
        language: 'ru',
        disclosure_ack_at: sql`now()`,
        store_audio: true,
        voice_agent_profile: 'QA_AUDIO_30D',
      })
      .execute();
    const read = () =>
      h.runtime.db
        .selectFrom('intake.intake_session')
        .select(['store_audio', 'voice_agent_profile'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
    expect(await read()).toEqual({ store_audio: false, voice_agent_profile: 'NO_AUDIO' });
    await h.runtime.db
      .updateTable('intake.intake_session')
      .set({ store_audio: true, voice_agent_profile: 'QA_AUDIO_30D' })
      .where('id', '=', id)
      .execute();
    expect(await read()).toEqual({ store_audio: false, voice_agent_profile: 'NO_AUDIO' });
  });

  it('USER_EDITED 2000 survives an STT tool call and the WF-11 post-call proposing 9000; WF-11 releases, deletes, meters', async () => {
    const s = await completedAccount(h, 'wf11');
    const started = await startVoice(s);
    expect(started.status).toBe(201);
    const sessionId = String(started.body['session_id']);
    // the client connects with its token; the vendor reports the server-side correlation (no session_ref exists)
    const conversationId = h.runtime.adapters.voiceFake.connect(
      String(started.body['conversation_token']),
      312,
    );

    const patch = await call(h, 'PATCH', `/api/v1/intake/sessions/${sessionId}/slots`, {
      token: s.accessToken,
      body: { slots: [{ key: 'annual_budget_eur', value: 2000 }] },
    });
    expect(patch.status).toBe(200);

    const tool = (secretValue: string, conv: string, slots: unknown[]) =>
      call(h, 'POST', '/api/v1/webhooks/elevenlabs/tools/save_profile_slots', {
        headers: { 'x-prometheus-tool-secret': secretValue },
        body: { conversation_id: conv, slots },
      });
    expect((await tool('wrong-secret', conversationId, [])).status).toBe(401);
    const saved = await tool(secret('voice_tool_shared_secret'), conversationId, [
      { key: 'annual_budget_eur', value: 9000 },
      { key: 'gpa_normalized_100', value: 84 },
    ]);
    expect(saved.status).toBe(200);
    // a conversation the vendor does not attribute to a held slot is refused
    expect((await tool(secret('voice_tool_shared_secret'), `conv_${randomUUID()}`, [])).status).toBe(401);
    const preview = await call(h, 'POST', '/api/v1/webhooks/elevenlabs/tools/preview_match_count', {
      headers: { 'x-prometheus-tool-secret': secret('voice_tool_shared_secret') },
      body: { conversation_id: conversationId },
    });
    expect(preview.status).toBe(200);
    expect(preview.body['match_count']).toBeNull(); // slots incomplete -> no count, never a guess

    const duration = 312;
    const raw = JSON.stringify({
      type: 'post_call_transcription',
      event_timestamp: Math.floor(Date.now() / 1000),
      data: {
        conversation_id: conversationId,
        status: 'done',
        metadata: { call_duration_secs: duration },
        analysis: {
          data_collection_results: {
            annual_budget_eur: { value: 9000 },
            prior_field_code: { value: 'CS_IT' },
          },
        },
      },
    });
    const post = (signature: string) =>
      call(h, 'POST', '/api/v1/webhooks/elevenlabs/post-call', {
        rawBody: raw,
        headers: { 'elevenlabs-signature': signature, 'content-type': 'application/json' },
      });
    const now = Math.floor(Date.now() / 1000);
    expect((await post(signPostCall('not-the-secret', raw, now))).status).toBe(401);
    expect((await post(signPostCall(secret('voice_webhook_hmac_secret'), raw, now - 3_600))).status).toBe(
      401,
    );
    const good = await post(signPostCall(secret('voice_webhook_hmac_secret'), raw, now));
    expect(good.status).toBe(200);
    expect(good.body).toMatchObject({
      status: 'ACCEPTED',
      applied: true,
      vendorAudioPresent: false,
      vendorDeleted: true,
    });
    const cost = Number(good.body['callCostUsd']);
    expect(cost).toBeCloseTo((duration / 60) * 0.08, 6);
    expect(cost).toBeLessThanOrEqual(0.79);

    const slots = await h.runtime.db
      .selectFrom('intake.slot_value')
      .select(['slot_key', 'value_json', 'source'])
      .where('applicant_id', '=', s.applicantId)
      .execute();
    expect(slots.find((x) => x.slot_key === 'annual_budget_eur')).toEqual({
      slot_key: 'annual_budget_eur',
      value_json: 2000,
      source: 'USER_EDITED',
    });
    expect(slots.find((x) => x.slot_key === 'prior_field_code')?.source).toBe('STT');
    expect(slots.find((x) => x.slot_key === 'gpa_normalized_100')?.source).toBe('STT');

    const session = await h.runtime.db
      .selectFrom('intake.intake_session as s')
      .innerJoin('intake.voice_slot as v', 'v.id', 's.id')
      .select([
        's.duration_seconds',
        's.vendor_audio_checked_at',
        's.vendor_audio_present',
        's.vendor_deleted_at',
        'v.release_reason',
        'v.conversation_id',
      ])
      .where('s.id', '=', sessionId)
      .executeTakeFirstOrThrow();
    expect(session.duration_seconds).toBe(duration);
    expect(session.release_reason).toBe('POST_CALL');
    expect(session.conversation_id).toBe(conversationId);
    expect(session.vendor_audio_checked_at).not.toBeNull();
    expect(session.vendor_audio_present).toBe(false);
    expect(session.vendor_deleted_at).not.toBeNull();
    expect(h.runtime.adapters.voiceFake.deletes).toContain(conversationId);
    const quota = () =>
      h.runtime.db
        .selectFrom('intake.voice_quota')
        .select(['calls_used', 'seconds_used'])
        .where('applicant_id', '=', s.applicantId)
        .executeTakeFirstOrThrow();
    expect(await quota()).toEqual({ calls_used: 1, seconds_used: duration });
    const ledger = () =>
      sql<{ n: string; total: string }>`
        SELECT count(*) AS n, coalesce(sum(estimated_cost_usd), 0) AS total FROM econ.ai_usage_ledger
         WHERE call_key = ${`voice:${sessionId}`} AND subsystem = 'VOICE'`.execute(h.runtime.db);
    const metered = (await ledger()).rows[0];
    expect(Number(metered?.total)).toBeLessThanOrEqual(0.79);

    // a replayed webhook joins the single-flight WF-11 run: nothing is released, charged or metered twice
    const replay = await post(
      signPostCall(secret('voice_webhook_hmac_secret'), raw, Math.floor(Date.now() / 1000)),
    );
    expect(replay.status).toBe(200);
    expect(await quota()).toEqual({ calls_used: 1, seconds_used: duration });
    expect((await ledger()).rows[0]).toEqual(metered);
  });

  const chatIntake = async (s: Session, scenario: (typeof CHAT_SCENARIOS)['polimi']) => {
    const start = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: true,
      body: {
        modality: 'CHAT',
        language: scenario.language,
        ai_disclosure_acknowledged: true,
        disclosure_copy_sha256: copySha256(scenario.language, 'intake.chat.ai_banner'),
        store_audio: false,
        turnstile_token: 'XXXX.DUMMY.TOKEN.XXXX',
      },
    });
    expect(start.status).toBe(201);
    expect(start.body['opening_line']).toBe(
      renderCopy(scenario.language, 'intake.chat.opening_line', { first_name: 'Aysel' }, { escape: 'none' }),
    );
    const sessionId = String(start.body['session_id']);
    const turn = await call(h, 'POST', `/api/v1/intake/sessions/${sessionId}/messages`, {
      token: s.accessToken,
      idem: true,
      body: { text: scenario.text },
    });
    expect(turn.status, JSON.stringify(turn.body)).toBe(200);
    expect(turn.body['reply']).toBe(scenario.reply);
    expect(turn.body['completeness_pct']).toBe(100);
    const done = await call(h, 'POST', `/api/v1/intake/sessions/${sessionId}/complete`, {
      token: s.accessToken,
      idem: true,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ profile_status: 'PROFILE_READY', profile_version: 1 });
    expect(Number(done.body['match_count'])).toBeGreaterThan(0);
    return sessionId;
  };

  it('chat intake + /complete persists Golden PoliMi / WUT matches; GET /matches + shortlist (foreign -> 404)', async () => {
    const polimi = await completedAccount(h, 'chatp1', { dob: '2005-04-10' });
    const wut = await completedAccount(h, 'chatp2', { dob: '2010-02-15', minor_notice_ack: minorAck() });
    await chatIntake(polimi, CHAT_SCENARIOS.polimi);
    await chatIntake(wut, CHAT_SCENARIOS.wut);

    for (const [s, program] of [
      [polimi, 'polimi:msc-cse'],
      [wut, 'wut:bsc-cs-networks'],
    ] as const) {
      const status = await h.runtime.db
        .selectFrom('identity.applicant')
        .select('status')
        .where('id', '=', s.applicantId)
        .executeTakeFirstOrThrow();
      expect(status.status).toBe('PROFILE_READY');
      const profile = await h.runtime.db
        .selectFrom('intake.academic_profile')
        .select(['profile_version', 'completeness_pct'])
        .where('applicant_id', '=', s.applicantId)
        .executeTakeFirstOrThrow();
      expect(profile).toEqual({ profile_version: 1, completeness_pct: 100 });
      const list = await call(h, 'GET', '/api/v1/matches', { token: s.accessToken });
      expect(list.status).toBe(200);
      const matches = list.body['matches'] as Array<Record<string, unknown>>;
      const golden = matches.find((m) => m['program_id'] === program);
      expect(golden, `${program} persisted`).toBeDefined();
      expect(golden).toMatchObject({
        is_shortlisted: false,
        pricing_tier_code: program.startsWith('polimi') ? 'T3' : 'T2',
      });
      const matchId = String(golden?.['match_id']);
      const on = await call(h, 'POST', `/api/v1/matches/${matchId}/shortlist`, {
        token: s.accessToken,
        idem: true,
        body: { on: true },
      });
      expect(on.status).toBe(200);
      expect(on.body).toEqual({ match_id: matchId, is_shortlisted: true });
      const shortlisted = await call(h, 'GET', '/api/v1/matches?shortlisted_only=true', {
        token: s.accessToken,
      });
      expect((shortlisted.body['matches'] as unknown[]).length).toBe(1);
      // ADR-026: another applicant can neither see nor touch this match
      const foreign = s === polimi ? wut : polimi;
      const steal = await call(h, 'POST', `/api/v1/matches/${matchId}/shortlist`, {
        token: foreign.accessToken,
        idem: true,
        body: { on: false },
      });
      expect(steal.status).toBe(404);
    }
    const fresh = await completedAccount(h, 'nointake');
    expect((await call(h, 'GET', '/api/v1/matches', { token: fresh.accessToken })).status).toBe(404);
  });
});
