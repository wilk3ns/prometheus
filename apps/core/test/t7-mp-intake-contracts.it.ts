import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copySha256 } from '@prometheus/copy';
import {
  CompleteIntakeResponse,
  IntakeSessionView,
  PatchSlotsResponse,
  StartChatSessionResponse,
  StartVoiceSessionReplay,
  StartVoiceSessionResponse,
} from '@prometheus/contracts';
import {
  PASS,
  call,
  completedAccount,
  openHarness,
  voiceSessionBody,
  type Harness,
} from './support/core-it.js';
import { voiceIt } from './support/voice-it.js';

/**
 * [T7 M-P][contracts] the intake route responses the browser mirrors are @prometheus/contracts schemas, and the routes answer exactly them (strict objects:
 * an added or dropped member fails here, not in the browser). `voice_region` is GLOBAL on the default workspace; the failing control is the schema refusing a body without it.
 */
describe('[T7-M-P] intake response contracts', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  const v = voiceIt(() => h);

  it('voice start (and its idempotent replay) carries voice_region', async () => {
    const s = await completedAccount(h, 'mp-voice');
    await v.releaseAll();
    const key = crypto.randomUUID();
    const first = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: key,
      body: voiceSessionBody(),
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const parsed = StartVoiceSessionResponse.parse(first.body);
    expect(parsed.voice_region).toBe('GLOBAL');
    expect(parsed.max_duration_seconds, 'a first call runs on the 480 s agent').toBe(480);
    const replay = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: key,
      body: voiceSessionBody(),
    });
    expect(StartVoiceSessionReplay.parse(replay.body).voice_region).toBe('GLOBAL');
    // CONTROL: the strict schema refuses a body that lost the member
    const { voice_region: _dropped, ...without } = first.body;
    expect(StartVoiceSessionResponse.safeParse(without).success).toBe(false);
  });

  it('chat start, session view, slot patch and completion (the chat turn schema is parsed in intake-eval.it.ts, where the cassettes are) answer their schemas', async () => {
    const s = await completedAccount(h, 'mp-chat');
    const start = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: true,
      body: {
        modality: 'CHAT',
        language: 'en',
        ai_disclosure_acknowledged: true,
        disclosure_copy_sha256: copySha256('en', 'intake.chat.ai_banner'),
        store_audio: false,
        turnstile_token: PASS,
      },
    });
    expect(start.status, JSON.stringify(start.body)).toBe(201);
    StartChatSessionResponse.parse(start.body);
    const id = String(start.body['session_id']);
    IntakeSessionView.parse(
      (await call(h, 'GET', `/api/v1/intake/sessions/${id}`, { token: s.accessToken })).body,
    );
    const slots = [
      ['diploma_country', 'AZ'],
      ['diploma_status', 'ISSUED'],
      ['target_season', '2027-FALL'],
      ['preferred_countries', []],
      ['instruction_languages', ['en']],
      ['household_income_under_25k_eur', 'UNKNOWN'],
      ['exams', []],
      ['annual_budget_eur', 12000],
      ['diploma_type', 'CIS_11YR_ATTESTAT'],
      ['years_of_schooling', 11],
      ['prior_instruction_language', 'az'],
      ['prior_emi_pct', 100],
      ['prior_field_code', 'STEM_QRUP_1'],
      ['gpa_normalized_100', 85],
      ['target_degree', 'BACHELOR'],
      ['target_fields', ['computer science']],
      ['open_to_scholarships', false],
    ].map(([key, value]) => ({ key, value }));
    const patched = await call(h, 'PATCH', `/api/v1/intake/sessions/${id}/slots`, {
      token: s.accessToken,
      body: { slots },
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const view = PatchSlotsResponse.parse(patched.body);
    expect(view.current_slots.every((x) => x.source === 'USER_EDITED')).toBe(true);
    const done = await call(h, 'POST', `/api/v1/intake/sessions/${id}/complete`, {
      token: s.accessToken,
      idem: true,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    CompleteIntakeResponse.parse(done.body);
  });
});
