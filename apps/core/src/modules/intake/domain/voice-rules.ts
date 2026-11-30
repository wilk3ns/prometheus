import type { ConsentKind, IntentRouteRequest, Locale, VoiceAgentProfile } from '@prometheus/contracts';

/**
 * Pure voice-intake rules (ENG-T3 §4.1-§4.4, COMM-ARCH-T3-RULINGS B3/B5).
 */

// ---- quota & mint cap (B5) -------------------------------------------------------------------------------

export interface QuotaState {
  readonly callsUsed: number;
  readonly secondsUsed: number;
  readonly retryUsed: boolean;
  readonly paidBonusAvailable: boolean;
  /** ENG-T4 Q4: the ONE paid bonus call was taken (monotonic `paid_bonus_available` stays the entitlement flag). */
  readonly paidBonusUsed: boolean;
  readonly abuseBanned: boolean;
}

export type CallKind = 'FREE' | 'RETRY' | 'BONUS';

export const MAX_CALL_SECONDS = 480;
export const SHORT_DROP_SECONDS = 45;
export const BONUS_TOTAL_SECONDS = 960;
/** `voice_slot.expires_at = acquired_at + 490 s` (call cap + teardown margin). */
export const SLOT_TTL_SECONDS = 490;

/**
 * T3 cycle-3 ruling (MEDIUM-1, DECISIONS 2026-11-30, pending ratification): the B5 per-call caps are enforced by
 * the VENDOR through fixed agent variants (agent-level `max_duration_seconds`, client overrides disabled), never
 * by a value that travels with the token. The mint picks the variant server-side from the call kind:
 *  - FREE (first call): 480 s;
 *  - RETRY (one short-drop retry after a < 45 s first call): 435 s, so 44 + 435 = 479 <= 480 unpaid seconds;
 *  - BONUS (paid bonus call): 465 s, allowed only while it fits the 960 s bonus total.
 */
export const AGENT_VARIANT_SECONDS: Readonly<Record<CallKind, number>> = {
  FREE: 480,
  RETRY: 435,
  BONUS: 465,
};

export type QuotaDecision =
  | { readonly allowed: true; readonly kind: CallKind; readonly maxDurationSeconds: number }
  | { readonly allowed: false };

/**
 * ENG-T3 §4.2 step 3: free first call, one `<45 s` short-drop retry, or a paid bonus call (fixed variants).
 * ENG-T4 Q4: the bonus needs `paid_bonus_available AND NOT paid_bonus_used` (exactly one paid bonus call).
 */
export function decideVoiceCall(q: QuotaState): QuotaDecision {
  if (q.abuseBanned) return { allowed: false };
  if (q.callsUsed === 0)
    return { allowed: true, kind: 'FREE', maxDurationSeconds: AGENT_VARIANT_SECONDS.FREE };
  if (q.callsUsed === 1 && !q.retryUsed && q.secondsUsed < SHORT_DROP_SECONDS) {
    return { allowed: true, kind: 'RETRY', maxDurationSeconds: AGENT_VARIANT_SECONDS.RETRY };
  }
  if (
    q.paidBonusAvailable &&
    !q.paidBonusUsed &&
    q.secondsUsed + AGENT_VARIANT_SECONDS.BONUS <= BONUS_TOTAL_SECONDS
  ) {
    return { allowed: true, kind: 'BONUS', maxDurationSeconds: AGENT_VARIANT_SECONDS.BONUS };
  }
  return { allowed: false };
}

/**
 * Worst-case vendor seconds an UNPAID applicant can consume (B5 c): the longest of a full first call, or a
 * short-dropped first call (< 45 s) followed by the retry variant.
 */
export function unpaidWorstCaseSeconds(): number {
  return Math.max(AGENT_VARIANT_SECONDS.FREE, SHORT_DROP_SECONDS - 1 + AGENT_VARIANT_SECONDS.RETRY);
}

/** `chk_voice_seconds_cap` ceiling (B5 b): 980 with a paid bonus, else 495. */
export function secondsCap(paidBonusAvailable: boolean): number {
  return paidBonusAvailable ? 980 : 495;
}

/** Rounds UP to the 6-decimal econ precision, ignoring binary floating-point noise below 1e-9 USD. */
export function usd6(n: number): number {
  return Math.ceil(n * 1_000_000 - 1e-3) / 1_000_000;
}

/** Platform USD of `seconds` at a per-minute rate (`econ.rate_card` VOICE_MINUTE), rounded up to 6 decimals. */
export function voicePlatformUsd(seconds: number, usdPerMinute: number): number {
  return usd6((Math.max(0, seconds) / 60) * usdPerMinute);
}

/** GR-CB-008: USD cap of one voice call (platform + conversation LLM). */
export const VOICE_CALL_CAP_USD = 0.79;

/** ENG-T4 Q2: per-call ceiling of the vendor-side conversation LLM ($0.64 platform for 480 s + $0.15 <= $0.79). */
export const VOICE_LLM_CEILING_USD = 0.15;

/** ENG-T4 Q2: the only agent LLMs voice may run on (fast mini / flash tiers), with bounded output and burst off. */
export const VOICE_LLM_ALLOWLIST: readonly string[] = [
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gpt-4.1-mini',
  'gpt-4o-mini',
];
export const VOICE_LLM_MAX_TOKENS = 250;

/** Opaque budget / ledger key of one voice call: the slot id, meaningless once the account is deleted. */
export function voiceCallKey(slotId: string): string {
  return 'voice:' + slotId;
}

/**
 * Budget / ledger key of a verified post-call conversation that cannot be attributed to its own slot (T3 cycle-2
 * HIGH): the HMAC proves it ran on our workspace, so it is metered as OUR cost under its conversation id.
 */
export function unattributedCallKey(conversationId: string): string {
  return 'voice:unattributed:' + conversationId;
}

/**
 * V1 (T3 review CRITICAL): a call is RESERVED inside the SERIALIZABLE slot acquisition, before any vendor token
 * exists: `calls_used + 1` and the worst-case seconds (the mint cap) are charged up front, so a client that never
 * lets the post-call webhook arrive still consumed its call. The short-drop retry flag is set at reservation.
 */
export function reserveCall(q: QuotaState, kind: CallKind, reservedSeconds: number): QuotaState {
  return {
    ...q,
    callsUsed: q.callsUsed + 1,
    secondsUsed: Math.min(secondsCap(q.paidBonusAvailable), q.secondsUsed + reservedSeconds),
    retryUsed: q.retryUsed || kind === 'RETRY',
    paidBonusUsed: q.paidBonusUsed || kind === 'BONUS',
  };
}

/** MINT_FAILED compensation: the reservation is returned exactly (no call happened; Q4 resets the bonus flag). */
export function refundCall(q: QuotaState, kind: CallKind, reservedSeconds: number): QuotaState {
  return {
    ...q,
    callsUsed: Math.max(0, q.callsUsed - 1),
    secondsUsed: Math.max(0, q.secondsUsed - reservedSeconds),
    retryUsed: kind === 'RETRY' ? false : q.retryUsed,
    paidBonusUsed: kind === 'BONUS' ? false : q.paidBonusUsed,
  };
}

/**
 * Reconciliation of a reserved call (B5 LEAST clamp kept):
 *  - VERIFIED (HMAC-verified post-call): the reservation is replaced by the actual duration;
 *  - EXPIRED (no verified post-call before the slot expired): charged as a FULL call, i.e. never below the
 *    reservation (the vendor-reported duration only counts when it is larger).
 */
export function reconcileCall(
  q: QuotaState,
  reservedSeconds: number,
  actualSeconds: number,
  mode: 'VERIFIED' | 'EXPIRED',
): QuotaState {
  const charged = mode === 'VERIFIED' ? Math.max(0, actualSeconds) : Math.max(reservedSeconds, actualSeconds);
  return {
    ...q,
    secondsUsed: Math.min(
      secondsCap(q.paidBonusAvailable),
      Math.max(0, q.secondsUsed - reservedSeconds + charged),
    ),
  };
}

/**
 * T3 cycle-2 HIGH (MISMATCH): a second conversation on a slot that already has one is charged to the slot's
 * applicant as one extra FULL call (`calls_used + 1`, + 480 s, clamped by the B5 CHECK ceiling).
 */
export function chargeExtraCall(q: QuotaState): QuotaState {
  return {
    ...q,
    callsUsed: q.callsUsed + 1,
    secondsUsed: Math.min(secondsCap(q.paidBonusAvailable), q.secondsUsed + MAX_CALL_SECONDS),
  };
}

// ---- disclosures (B3) --------------------------------------------------------------------------------------

export type DisclosureKey =
  'intake.chat.ai_banner' | 'intake.voice.ai_banner' | 'intake.voice.qa_audio_banner';

export interface DisclosureInput {
  readonly modality: 'VOICE' | 'CHAT';
  readonly language: Locale;
  readonly storeAudioRequested: boolean;
  readonly disclosureSha256: string;
  readonly uzbekistan: boolean;
}

export interface ConsentToLog {
  readonly kind: ConsentKind;
  readonly granted: boolean;
  readonly copyKey: DisclosureKey;
}

export type DisclosureDecision =
  | {
      readonly ok: true;
      readonly modality: 'TEXT_CHAT' | 'WEBRTC_VOICE';
      readonly profile: VoiceAgentProfile;
      readonly storeAudio: boolean;
      /** The banner whose hash is stored on the session (what was truthfully disclosed for this profile). */
      readonly disclosureKey: DisclosureKey;
      readonly consents: readonly ConsentToLog[];
    }
  | { readonly ok: false };

/**
 * ENG-T3 §4.2 (B3):
 *  - CHAT: `intake.chat.ai_banner` -> TEXT_CHAT / NO_AUDIO, AI_CHAT_DISCLOSURE;
 *  - VOICE, UZ citizenship or residence (GR-PRV-006): either voice banner accepted, coerced to NO_AUDIO. ENG-T4 Q5:
 *    never a hash the user did not see: AI_VOICE_DISCLOSURE (granted) binds the banner the client SUBMITTED; if that
 *    was `intake.voice.qa_audio_banner` with `store_audio: true`, VOICE_QA_AUDIO_30D is recorded granted=false
 *    with that same banner (the call still runs on NO_AUDIO);
 *  - VOICE, non-UZ: store_audio=false needs `intake.voice.ai_banner` (NO_AUDIO); store_audio=true needs
 *    `intake.voice.qa_audio_banner` (QA_AUDIO_30D, AI_VOICE_DISCLOSURE + VOICE_QA_AUDIO_30D granted=true).
 */
export function decideDisclosure(
  input: DisclosureInput,
  sha: (locale: Locale, key: DisclosureKey) => string,
): DisclosureDecision {
  const matches = (key: DisclosureKey) => input.disclosureSha256 === sha(input.language, key);
  if (input.modality === 'CHAT') {
    if (!matches('intake.chat.ai_banner')) return { ok: false };
    return {
      ok: true,
      modality: 'TEXT_CHAT',
      profile: 'NO_AUDIO',
      storeAudio: false,
      disclosureKey: 'intake.chat.ai_banner',
      consents: [{ kind: 'AI_CHAT_DISCLOSURE', granted: true, copyKey: 'intake.chat.ai_banner' }],
    };
  }
  if (input.uzbekistan) {
    const shown: DisclosureKey | undefined = matches('intake.voice.ai_banner')
      ? 'intake.voice.ai_banner'
      : matches('intake.voice.qa_audio_banner')
        ? 'intake.voice.qa_audio_banner'
        : undefined;
    if (shown === undefined) return { ok: false };
    return {
      ok: true,
      modality: 'WEBRTC_VOICE',
      profile: 'NO_AUDIO',
      storeAudio: false,
      disclosureKey: shown,
      consents: [
        { kind: 'AI_VOICE_DISCLOSURE', granted: true, copyKey: shown },
        ...(input.storeAudioRequested && shown === 'intake.voice.qa_audio_banner'
          ? [{ kind: 'VOICE_QA_AUDIO_30D' as const, granted: false, copyKey: shown }]
          : []),
      ],
    };
  }
  if (!input.storeAudioRequested) {
    if (!matches('intake.voice.ai_banner')) return { ok: false };
    return {
      ok: true,
      modality: 'WEBRTC_VOICE',
      profile: 'NO_AUDIO',
      storeAudio: false,
      disclosureKey: 'intake.voice.ai_banner',
      consents: [{ kind: 'AI_VOICE_DISCLOSURE', granted: true, copyKey: 'intake.voice.ai_banner' }],
    };
  }
  if (!matches('intake.voice.qa_audio_banner')) return { ok: false };
  return {
    ok: true,
    modality: 'WEBRTC_VOICE',
    profile: 'QA_AUDIO_30D',
    storeAudio: true,
    disclosureKey: 'intake.voice.qa_audio_banner',
    consents: [
      { kind: 'AI_VOICE_DISCLOSURE', granted: true, copyKey: 'intake.voice.qa_audio_banner' },
      { kind: 'VOICE_QA_AUDIO_30D', granted: true, copyKey: 'intake.voice.qa_audio_banner' },
    ],
  };
}

export function isUzbekistan(citizenship: string | null, residence: string | null): boolean {
  return citizenship === 'UZ' || residence === 'UZ';
}

// ---- Gate 2 intent router -----------------------------------------------------------------------------------

export type ColdTrafficMode = 'ALLOW' | 'CHAT_REDIRECT_COLD';

export interface IntentContext {
  /** `attribution_json.utm_class` ([ASSUMPTION] `COLD` = cold paid traffic). */
  readonly utmClass: string | undefined;
  readonly coldTrafficMode: ColdTrafficMode;
  readonly quota: QuotaDecision;
  /** ENG-T4 §0.3 5(a): the vendor agent policy is verified (voice not degraded / killed). */
  readonly voiceAvailable: boolean;
}

export interface IntentDecision {
  readonly route: 'VOICE_ELIGIBLE' | 'CHAT_REDIRECT';
  readonly reason:
    'VOICE_AVAILABLE' | 'COLD_TRAFFIC_CHAT_ONLY' | 'VOICE_QUOTA_EXHAUSTED' | 'VOICE_UNAVAILABLE';
}

/** CB-01: cold paid traffic is chat-only while the breaker mode says so (enforced at session start too). */
export function coldTrafficBlocksVoice(mode: ColdTrafficMode, utmClass: string | undefined): boolean {
  return mode === 'CHAT_REDIRECT_COLD' && utmClass === 'COLD';
}

/**
 * The three taps are recorded by the caller; routing depends only on voice availability (ENG-T4 5(a): degraded or
 * killed voice redirects to chat), CB-01 and the voice quota (ENG-T3 §4.1).
 */
export function decideIntentRoute(_taps: IntentRouteRequest, ctx: IntentContext): IntentDecision {
  if (!ctx.voiceAvailable) return { route: 'CHAT_REDIRECT', reason: 'VOICE_UNAVAILABLE' };
  if (coldTrafficBlocksVoice(ctx.coldTrafficMode, ctx.utmClass)) {
    return { route: 'CHAT_REDIRECT', reason: 'COLD_TRAFFIC_CHAT_ONLY' };
  }
  if (!ctx.quota.allowed) return { route: 'CHAT_REDIRECT', reason: 'VOICE_QUOTA_EXHAUSTED' };
  return { route: 'VOICE_ELIGIBLE', reason: 'VOICE_AVAILABLE' };
}
