import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { copySha256 } from '@prometheus/copy';
import {
  completeness,
  coldTrafficBlocksVoice,
  decideDisclosure,
  decideIntentRoute,
  decideVoiceCall,
  reconcileCall,
  refundCall,
  chargeExtraCall,
  unpaidWorstCaseSeconds,
  AGENT_VARIANT_SECONDS,
  VOICE_CALL_CAP_USD,
  reserveCall,
  retryDelays,
  screenReply,
  secondsCap,
  validatePatches,
  DEFAULT_VENDOR_RETRY,
  type QuotaState,
} from '../src/modules/intake/index.js';

/** A verified call: reserved at acquisition, reconciled to the actual seconds by WF-11. */
function verifiedCall(q: QuotaState, actual: number): QuotaState {
  const d = decideVoiceCall(q);
  if (!d.allowed) throw new Error('call not allowed');
  return reconcileCall(
    reserveCall(q, d.kind, d.maxDurationSeconds),
    d.maxDurationSeconds,
    actual,
    'VERIFIED',
  );
}

const fresh: QuotaState = {
  callsUsed: 0,
  secondsUsed: 0,
  retryUsed: false,
  paidBonusAvailable: false,
  paidBonusUsed: false,
  abuseBanned: false,
};

describe('[T3-G5] voice quota & B5 mint caps', () => {
  it('[MEDIUM-1-cycle2] first call 480 s; <45 s short-drop retry = the fixed 435 s agent; then exhausted', () => {
    expect(decideVoiceCall(fresh)).toEqual({ allowed: true, kind: 'FREE', maxDurationSeconds: 480 });
    const dropped = verifiedCall(fresh, 40);
    expect(dropped).toMatchObject({ callsUsed: 1, secondsUsed: 40, retryUsed: false });
    expect(decideVoiceCall(dropped)).toEqual({ allowed: true, kind: 'RETRY', maxDurationSeconds: 435 });
    const afterRetry = verifiedCall(dropped, 435);
    expect(afterRetry).toMatchObject({ callsUsed: 2, secondsUsed: 475, retryUsed: true });
    expect(decideVoiceCall(afterRetry)).toEqual({ allowed: false });
    expect(decideVoiceCall(verifiedCall(fresh, 45))).toEqual({ allowed: false });
  });

  it('[V1] the call is charged at reservation: no post-call means a full call, and no second free call', () => {
    const reserved = reserveCall(fresh, 'FREE', 480);
    expect(reserved).toMatchObject({ callsUsed: 1, secondsUsed: 480 });
    expect(decideVoiceCall(reserved)).toEqual({ allowed: false }); // re-acquire after expiry is denied
    // EXPIRED reconciliation never charges less than the reservation
    expect(reconcileCall(reserved, 480, 30, 'EXPIRED').secondsUsed).toBe(480);
    // MINT_FAILED refunds exactly
    expect(refundCall(reserved, 'FREE', 480)).toEqual(fresh);
    const retry = reserveCall(verifiedCall(fresh, 20), 'RETRY', 435);
    expect(refundCall(retry, 'RETRY', 435)).toMatchObject({
      callsUsed: 1,
      secondsUsed: 20,
      retryUsed: false,
    });
  });

  it('[HIGH-5] the vendor-deletion backoff doubles, never waits > 1 h, and stays within ~24 h', () => {
    const delays = retryDelays(DEFAULT_VENDOR_RETRY);
    expect(delays[0]).toBe(1_000);
    expect(Math.max(...delays)).toBeLessThanOrEqual(3_600_000);
    const total = delays.reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(24 * 3_600_000);
    expect(total).toBeGreaterThan(20 * 3_600_000);
  });

  it('[B5] a retry after a 40 s drop never overflows chk_voice_seconds_cap, even with teardown jitter', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 44 }), fc.integer({ min: 0, max: 60 }), (drop, jitter) => {
        const first = verifiedCall(fresh, drop);
        const d = decideVoiceCall(first);
        if (!d.allowed) throw new Error('retry expected');
        const held = reserveCall(first, d.kind, d.maxDurationSeconds);
        expect(held.secondsUsed).toBeLessThanOrEqual(secondsCap(false));
        const after = reconcileCall(held, d.maxDurationSeconds, d.maxDurationSeconds + jitter, 'VERIFIED');
        expect(after.secondsUsed).toBeLessThanOrEqual(secondsCap(false));
        expect(first.secondsUsed + d.maxDurationSeconds).toBeLessThanOrEqual(480);
      }),
    );
  });

  it('[MEDIUM-1-cycle2] paid bonus: the fixed 465 s agent, only while it fits 960 s; CHECK cap 980', () => {
    const q: QuotaState = {
      ...fresh,
      callsUsed: 1,
      secondsUsed: 480,
      retryUsed: false,
      paidBonusAvailable: true,
    };
    expect(decideVoiceCall(q)).toEqual({ allowed: true, kind: 'BONUS', maxDurationSeconds: 465 });
    expect(decideVoiceCall({ ...q, secondsUsed: 495 })).toEqual({
      allowed: true,
      kind: 'BONUS',
      maxDurationSeconds: 465,
    });
    const held = reserveCall(q, 'BONUS', 465);
    expect(reconcileCall(held, 465, 600, 'VERIFIED').secondsUsed).toBe(980); // LEAST clamp
    // a bonus that no longer fits the 960 s total is refused (never a shorter, client-visible cap)
    expect(decideVoiceCall({ ...q, secondsUsed: 496 })).toEqual({ allowed: false });
    expect(decideVoiceCall({ ...q, secondsUsed: 960 })).toEqual({ allowed: false });
    expect(decideVoiceCall({ ...fresh, abuseBanned: true })).toEqual({ allowed: false });
  });
});

describe('[T3-G5][MEDIUM-1-cycle2] B5 unpaid worst case under the fixed agent variants', () => {
  /** ENG-T3 §4.4 step 4 platform rate (econ.rate_card elevenlabs / agents-standard VOICE_MINUTE). */
  const PLATFORM_USD_PER_MINUTE = 0.08;

  it('the variants are 480 / 435 / 465 s and an unpaid applicant can never exceed 480 vendor seconds', () => {
    expect(AGENT_VARIANT_SECONDS).toEqual({ FREE: 480, RETRY: 435, BONUS: 465 });
    expect(unpaidWorstCaseSeconds()).toBe(480);
    // exhaustive over every short drop: drop + the retry agent cap stays within 480 s
    for (let drop = 0; drop < 45; drop += 1) {
      const d = decideVoiceCall(verifiedCall(fresh, drop));
      expect(d.allowed && d.kind === 'RETRY' && drop + d.maxDurationSeconds <= 480).toBe(true);
    }
    // an unpaid applicant never reaches a bonus call
    expect(decideVoiceCall(verifiedCall(verifiedCall(fresh, 44), 435))).toEqual({ allowed: false });
  });

  it('the unpaid worst case stays within the $0.79 call cap with the conversation LLM headroom', () => {
    const platformUsd = (unpaidWorstCaseSeconds() / 60) * PLATFORM_USD_PER_MINUTE;
    expect(platformUsd).toBeCloseTo(0.64, 6);
    // [DERIVED] headroom left for the vendor-reported conversation LLM cost (no LLM estimate is specified
    // upstream; the runtime VOICE_CALL_BUDGET_BREACH P1 meters the real LLM rows against the same cap)
    const llmHeadroomUsd = VOICE_CALL_CAP_USD - platformUsd;
    expect(llmHeadroomUsd).toBeCloseTo(0.15, 6);
    expect(platformUsd + llmHeadroomUsd).toBeLessThanOrEqual(VOICE_CALL_CAP_USD);
  });

  it('[HIGH-cycle2] a second conversation on a slot is charged as one extra full call (CHECK-clamped)', () => {
    const used = verifiedCall(fresh, 100);
    expect(chargeExtraCall(used)).toMatchObject({ callsUsed: 2, secondsUsed: 495 });
    expect(chargeExtraCall({ ...used, paidBonusAvailable: true })).toMatchObject({
      callsUsed: 2,
      secondsUsed: 580,
    });
    expect(decideVoiceCall(chargeExtraCall(verifiedCall(fresh, 10)))).toEqual({ allowed: false });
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

  it('[T4-G8][Q5] UZ voice: either banner accepted, always NO_AUDIO, consents bind ONLY the banner submitted', () => {
    // ai_banner shown (even with store_audio requested): only AI_VOICE_DISCLOSURE on ai_banner, nothing unseen
    const ai = decide('VOICE', true, 'intake.voice.ai_banner', true);
    expect(ai).toMatchObject({
      ok: true,
      profile: 'NO_AUDIO',
      storeAudio: false,
      disclosureKey: 'intake.voice.ai_banner',
    });
    expect(ai.ok && ai.consents.map((c) => `${c.kind}:${c.granted}:${c.copyKey}`)).toEqual([
      'AI_VOICE_DISCLOSURE:true:intake.voice.ai_banner',
    ]);
    // qa_audio_banner shown with store_audio=true: both records bind the qa banner; QA audio refused (granted=false)
    const qa = decide('VOICE', true, 'intake.voice.qa_audio_banner', true);
    expect(qa).toMatchObject({
      ok: true,
      profile: 'NO_AUDIO',
      storeAudio: false,
      disclosureKey: 'intake.voice.qa_audio_banner',
    });
    expect(qa.ok && qa.consents.map((c) => `${c.kind}:${c.granted}:${c.copyKey}`)).toEqual([
      'AI_VOICE_DISCLOSURE:true:intake.voice.qa_audio_banner',
      'VOICE_QA_AUDIO_30D:false:intake.voice.qa_audio_banner',
    ]);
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
    expect(
      decideIntentRoute(taps, { utmClass: 'COLD', coldTrafficMode: 'ALLOW', quota, voiceAvailable: true })
        .route,
    ).toBe('VOICE_ELIGIBLE');
    expect(
      decideIntentRoute(taps, {
        utmClass: 'COLD',
        coldTrafficMode: 'CHAT_REDIRECT_COLD',
        quota,
        voiceAvailable: true,
      }).route,
    ).toBe('CHAT_REDIRECT');
    expect(
      decideIntentRoute(taps, {
        utmClass: undefined,
        coldTrafficMode: 'ALLOW',
        quota: { allowed: false },
        voiceAvailable: true,
      }),
    ).toEqual({
      route: 'CHAT_REDIRECT',
      reason: 'VOICE_QUOTA_EXHAUSTED',
    });
  });

  it('[MEDIUM-2] CB-01 blocks voice for cold traffic only while the breaker mode says so', () => {
    expect(coldTrafficBlocksVoice('CHAT_REDIRECT_COLD', 'COLD')).toBe(true);
    expect(coldTrafficBlocksVoice('CHAT_REDIRECT_COLD', 'WARM')).toBe(false);
    expect(coldTrafficBlocksVoice('ALLOW', 'COLD')).toBe(false);
  });

  it('[MEDIUM-7] chat replies with foreign links, money amounts or dates are withheld', () => {
    const allowed = [{ host: 'polimi.it', allowSubdomains: true }];
    expect(screenReply('Which field did you study?', allowed)).toEqual({ ok: true });
    expect(screenReply('See https://www.polimi.it/en/international for details.', allowed)).toEqual({
      ok: true,
    });
    expect(screenReply('Apply at https://cheap-agency.example.com now', allowed)).toMatchObject({
      reason: 'URL',
    });
    expect(screenReply('Tuition is only €3,943 per year!', allowed)).toMatchObject({ reason: 'MONEY' });
    expect(screenReply('The fee is 3943 EUR.', allowed)).toMatchObject({ reason: 'MONEY' });
    expect(screenReply('The deadline is 15 July.', allowed)).toMatchObject({ reason: 'DATE' });
    expect(screenReply('Deadline 2027-07-15', allowed)).toMatchObject({ reason: 'DATE' });
  });
});
