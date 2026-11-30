import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copySha256 } from '@prometheus/copy';
import { PASS, call, completedAccount, openHarness, type Harness } from './support/core-it.js';
import { captureEvents, voiceIt } from './support/voice-it.js';

/**
 * [T3-G5][LOW-1-cycle2] An unverifiable vendor agent policy fails closed on VOICE ONLY: the core boots (auth and chat
 * stay up), voice start returns 503 VOICE_UNAVAILABLE without reserving anything, a P1 is raised, and the next
 * sweep that verifies the policy re-enables voice.
 */
describe('[T3-G5][LOW-1-cycle2] voice-only disable on an unverifiable vendor policy', () => {
  let h: Harness;
  let bootEvents: ReturnType<typeof captureEvents>;
  beforeAll(async () => {
    bootEvents = captureEvents();
    try {
      // the policy is unverifiable BEFORE boot: openCoreRuntime must still succeed
      h = await openHarness({}, (adapters) => {
        adapters.voiceFake.failPolicy(true);
      });
    } finally {
      bootEvents.restore();
    }
  });
  afterAll(async () => {
    await h?.close();
  });

  const v = voiceIt(() => h);

  const startChat = (token: string) =>
    call(h, 'POST', '/api/v1/intake/sessions', {
      token,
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

  it('the core booted with voice disabled and raised P1 VOICE_POLICY_UNVERIFIED', () => {
    expect(h.runtime.voicePolicy.isAvailable()).toBe(false);
    expect(bootEvents.named('VOICE_POLICY_UNVERIFIED')).toContainEqual(
      expect.objectContaining({ severity: 'P1' }),
    );
  });

  it('voice start -> 503 VOICE_UNAVAILABLE (nothing reserved, nothing minted); chat still starts', async () => {
    const s = await completedAccount(h, 'policy');
    const mints = h.runtime.adapters.voiceFake.mints.length;
    const voice = await v.voiceAgain(s);
    expect(voice.status).toBe(503);
    expect(voice.body['code']).toBe('VOICE_UNAVAILABLE');
    expect(await v.quota(s)).toMatchObject({ calls_used: 0, seconds_used: 0 });
    expect(h.runtime.adapters.voiceFake.mints.length).toBe(mints);
    expect((await startChat(s.accessToken)).status).toBe(201);
  });

  it('a sweep that verifies the policy re-enables voice; a later failure disables it again', async () => {
    h.runtime.adapters.voiceFake.failPolicy(false);
    // T4 carry-in A1: the sweep reports each isolated job separately
    expect(await h.runtime.sweep()).toMatchObject({ voicePolicy: { voiceAvailable: true } });
    const s = await completedAccount(h, 'policyok');
    const started = await v.startVoice(s);
    expect(started.token).toMatch(/^fake-token\./);
    h.runtime.adapters.voiceFake.failPolicy(true);
    expect(await h.runtime.sweep()).toMatchObject({ voicePolicy: { voiceAvailable: false } });
    const s2 = await completedAccount(h, 'policyoff');
    expect((await v.voiceAgain(s2)).status).toBe(503);
  });
});
