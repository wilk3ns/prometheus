import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { copySha256 } from '@prometheus/copy';
import {
  SessionRefSigner,
  completeness,
  decideDisclosure,
  decideIntentRoute,
  decideVoiceCall,
  quotaAfterCall,
  secondsCap,
  validatePatches,
  type QuotaState,
} from '../src/modules/intake/index.js';

const fresh: QuotaState = {
  callsUsed: 0,
  secondsUsed: 0,
  retryUsed: false,
  paidBonusAvailable: false,
  abuseBanned: false,
};

describe('[T3-G5] voice quota & B5 mint caps', () => {
  it('first call 480 s; <45 s short-drop retry = 480 - used; then exhausted', () => {
    expect(decideVoiceCall(fresh)).toEqual({ allowed: true, kind: 'FREE', maxDurationSeconds: 480 });
    const dropped = quotaAfterCall(fresh, 40);
    expect(dropped).toMatchObject({ callsUsed: 1, secondsUsed: 40, retryUsed: false });
    expect(decideVoiceCall(dropped)).toEqual({ allowed: true, kind: 'RETRY', maxDurationSeconds: 440 });
    const afterRetry = quotaAfterCall(dropped, 440);
    expect(afterRetry).toMatchObject({ callsUsed: 2, secondsUsed: 480, retryUsed: true });
    expect(decideVoiceCall(afterRetry)).toEqual({ allowed: false });
    expect(decideVoiceCall(quotaAfterCall(fresh, 45))).toEqual({ allowed: false });
  });

  it('[B5] a retry after a 40 s drop never overflows chk_voice_seconds_cap, even with teardown jitter', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 44 }), fc.integer({ min: 0, max: 60 }), (drop, jitter) => {
        const first = quotaAfterCall(fresh, drop);
        const d = decideVoiceCall(first);
        if (!d.allowed) throw new Error('retry expected');
        const after = quotaAfterCall(first, d.maxDurationSeconds + jitter);
        expect(after.secondsUsed).toBeLessThanOrEqual(secondsCap(false));
        expect(first.secondsUsed + d.maxDurationSeconds).toBeLessThanOrEqual(480);
      }),
    );
  });

  it('paid bonus: min(480, 960 - used), CHECK cap 980 with the bonus', () => {
    const q: QuotaState = {
      ...fresh,
      callsUsed: 2,
      secondsUsed: 700,
      retryUsed: true,
      paidBonusAvailable: true,
    };
    expect(decideVoiceCall(q)).toEqual({ allowed: true, kind: 'BONUS', maxDurationSeconds: 260 });
    expect(quotaAfterCall(q, 400).secondsUsed).toBe(980); // LEAST clamp
    expect(decideVoiceCall({ ...q, secondsUsed: 960 })).toEqual({ allowed: false });
    expect(decideVoiceCall({ ...fresh, abuseBanned: true })).toEqual({ allowed: false });
  });
});

describe('[T3-G6] B3 disclosure rules per modality and UZ (zero false disclosures)', () => {
  const sha = (k: 'intake.chat.ai_banner' | 'intake.voice.ai_banner' | 'intake.voice.qa_audio_banner') =>
    copySha256('ru', k);
  const decide = (modality: 'VOICE' | 'CHAT', store: boolean, key: Parameters<typeof sha>[0], uz = false) =>
    decideDisclosure(
      { modality, language: 'ru', storeAudioRequested: store, disclosureSha256: sha(key), uzbekistan: uz },
      (l, k) => copySha256(l, k),
    );

  it('CHAT needs the chat banner -> TEXT_CHAT / NO_AUDIO / AI_CHAT_DISCLOSURE', () => {
    expect(decide('CHAT', false, 'intake.voice.ai_banner').ok).toBe(false);
    const d = decide('CHAT', true, 'intake.chat.ai_banner');
    expect(d).toMatchObject({ ok: true, modality: 'TEXT_CHAT', profile: 'NO_AUDIO', storeAudio: false });
  });

  it('non-UZ voice: store_audio=false needs ai_banner, store_audio=true needs qa_audio_banner', () => {
    expect(decide('VOICE', false, 'intake.voice.qa_audio_banner').ok).toBe(false);
    expect(decide('VOICE', true, 'intake.voice.ai_banner').ok).toBe(false);
    expect(decide('VOICE', false, 'intake.voice.ai_banner')).toMatchObject({ ok: true, profile: 'NO_AUDIO' });
    const qa = decide('VOICE', true, 'intake.voice.qa_audio_banner');
    expect(qa).toMatchObject({ ok: true, profile: 'QA_AUDIO_30D', storeAudio: true });
    expect(qa.ok && qa.consents.map((c) => `${c.kind}:${c.granted}`)).toEqual([
      'AI_VOICE_DISCLOSURE:true',
      'VOICE_QA_AUDIO_30D:true',
    ]);
  });

  it('UZ voice: either banner accepted, always NO_AUDIO, VOICE_QA_AUDIO_30D logged as granted=false', () => {
    for (const key of ['intake.voice.ai_banner', 'intake.voice.qa_audio_banner'] as const) {
      const d = decide('VOICE', true, key, true);
      expect(d).toMatchObject({
        ok: true,
        profile: 'NO_AUDIO',
        storeAudio: false,
        disclosureKey: 'intake.voice.ai_banner',
      });
      expect(d.ok && d.consents.map((c) => `${c.kind}:${c.granted}:${c.copyKey}`)).toEqual([
        'AI_VOICE_DISCLOSURE:true:intake.voice.ai_banner',
        'VOICE_QA_AUDIO_30D:false:intake.voice.qa_audio_banner',
      ]);
    }
  });
});

describe('[T3-G6] slots, intent router and session_ref', () => {
  it('re-validates untrusted patches and computes completeness over the mandatory slots', () => {
    const v = validatePatches([
      { key: 'gpa_normalized_100', value: 84 },
      { key: 'gpa_normalized_100', value: 140 },
      { key: 'made_up', value: 1 },
    ]);
    expect(v.valid).toHaveLength(1);
    expect(v.rejected.map((r) => r.key)).toEqual(['gpa_normalized_100', 'made_up']);
    expect(completeness({}).pct).toBe(0);
    expect(completeness({ diploma_status: 'IN_PROGRESS' }).missing).toContain('expected_diploma_month');
  });

  it('CB-01 cold-traffic hook and quota decide the route', () => {
    const taps = {
      degree_stage: 'SCHOOL_FINAL_YEAR',
      target_intake: 'NEXT_YEAR',
      exam_readiness: 'PREPARING',
    } as const;
    const quota = decideVoiceCall(fresh);
    expect(decideIntentRoute(taps, { utmClass: 'COLD', coldTrafficMode: 'ALLOW', quota }).route).toBe(
      'VOICE_ELIGIBLE',
    );
    expect(
      decideIntentRoute(taps, { utmClass: 'COLD', coldTrafficMode: 'CHAT_REDIRECT_COLD', quota }).route,
    ).toBe('CHAT_REDIRECT');
    expect(
      decideIntentRoute(taps, { utmClass: undefined, coldTrafficMode: 'ALLOW', quota: { allowed: false } }),
    ).toEqual({
      route: 'CHAT_REDIRECT',
      reason: 'VOICE_QUOTA_EXHAUSTED',
    });
  });

  it('session_ref is unforgeable and binds exactly one session id', () => {
    const signer = new SessionRefSigner('k'.repeat(40));
    const id = '0193f2a0-0000-7000-8000-0000000000aa';
    const ref = signer.sign(id);
    expect(signer.verify(ref)).toBe(id);
    expect(signer.verify(ref.replace(/.$/, ref.endsWith('A') ? 'B' : 'A'))).toBeUndefined();
    expect(signer.verify(`0193f2a0-0000-7000-8000-0000000000ab${ref.slice(36)}`)).toBeUndefined();
    expect(new SessionRefSigner('x'.repeat(40)).verify(ref)).toBeUndefined();
  });
});
