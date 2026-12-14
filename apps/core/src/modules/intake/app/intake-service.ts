import {
  ApiError,
  type ApplicantMatchInput,
  type IntentRouteRequest,
  type MatchResult,
  type SlotKey,
  type StartSessionRequest,
} from '@prometheus/contracts';
import { copySha256, renderCopy } from '@prometheus/copy';
import {
  VoiceVendorError,
  type BotProtectionPort,
  type RateLimitPort,
  type VoiceAgentPort,
} from '@prometheus/infra-ports';
import type { ServerEventPort } from '@prometheus/infra-ports';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import {
  completeness,
  toAcademicProfile,
  toMatchInput,
  validatePatches,
  type SlotMap,
} from '../domain/slots.js';
import {
  AGENT_VARIANT_SECONDS,
  SLOT_TTL_SECONDS,
  coldTrafficBlocksVoice,
  decideDisclosure,
  decideIntentRoute,
  decideVoiceCall,
  isUzbekistan,
  type ColdTrafficMode,
} from '../domain/voice-rules.js';
import type {
  ApplicantGate,
  ChatBudgetPort,
  IntakeChatPort,
  IntakeStore,
  NewSessionRecord,
  ReplyGuardPort,
  SessionRow,
  SlotAcquisition,
  StoredSlot,
  VoiceAvailability,
} from './ports.js';

/**
 * Intake application service (ENG-T3 §4.1-§4.3): Gate 2 intent router, session start (chat or SERIALIZABLE voice
 * slot + vendor token mint with compensation), chat turns, user slot edits and intake completion -> persisted $0
 * matches. All model / vendor output is untrusted and re-validated before anything is written.
 */
export interface Matcher {
  match(input: ApplicantMatchInput): Promise<MatchResult>;
}

export interface IntakeConfig {
  readonly maxConcurrent: number;
  readonly planConcurrency: number;
  readonly coldTrafficMode: ColdTrafficMode;
  readonly activeSeason: string;
}

/**
 * C1 chat ceilings (T3 review HIGH-3, coordinator ruling): server-side turn index, 40 turns per session, 3 chat
 * sessions per applicant per UTC day, $0.25 per applicant per UTC day on top of the per-turn $0.02 route cap.
 */
export const CHAT_LIMITS = {
  maxTurnsPerSession: 40,
  maxSessionsPerDay: 3,
  dailyUsdPerApplicant: 0.25,
  /** Worst case of one turn (the RTE-intake.chat per-call cap), reserved against the daily budget. */
  perTurnReserveUsd: 0.02,
  turnsPerMinute: 10,
} as const;

export interface IntakeServiceDeps {
  /** Funnel step 4 (`intake_completed`): told AFTER the completion commits. Absent in compositions that run no analytics. */
  readonly events?: ServerEventPort;
  readonly store: IntakeStore;
  readonly chat: IntakeChatPort;
  readonly matcher: Matcher;
  readonly bot: BotProtectionPort;
  readonly voice: VoiceAgentPort;
  /** LOW-1: voice is refused (503 VOICE_UNAVAILABLE) while the vendor agent policy is unverified; chat stays up. */
  readonly voicePolicy: VoiceAvailability;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly config: IntakeConfig;
  readonly rateLimit: RateLimitPort;
  readonly chatBudget: ChatBudgetPort;
  /** The shared claim validator in INTAKE mode (TC-19 F-13). */
  readonly replyGuard: ReplyGuardPort;
  /**
   * Opaque, non-reversible reference of an identity anchor for budget / rate-limit keys (HIGH-4: no ids at rest;
   * carry-in D1: the chat caps are keyed on the identity anchor, aligned with the 180-day tombstone).
   */
  readonly opaqueAnchorRef: (identityAnchorHmac: string) => string;
}

export const COMPLETION_THRESHOLD_PCT = 90;

/** D1: the per-UTC-day chat USD budget key of an identity anchor (shared with the U-2 tombstone hook). */
export function chatBudgetKey(anchorRef: string, dayUtc: string): string {
  return `chat:${anchorRef}:${dayUtc}`;
}

export function slotMap(slots: readonly StoredSlot[]): SlotMap {
  const map: SlotMap = {};
  for (const s of slots) map[s.key] = s.value;
  return map;
}

function slotView(slots: readonly StoredSlot[]) {
  return slots.map((s) => ({ key: s.key, value: s.value, source: s.source }));
}

/**
 * ENG-T3 §4.2 `acquireVoiceSlot` with typed errors. The store re-asserts the profile gate (and the <18 minor
 * acknowledgement) inside the SERIALIZABLE transaction, so calling this directly can never bypass the gate.
 */
export async function acquireVoiceSlot(
  store: IntakeStore,
  record: NewSessionRecord,
  limits: { readonly maxConcurrent: number; readonly slotTtlSeconds: number },
): Promise<Extract<SlotAcquisition, { kind: 'ACQUIRED' }>> {
  const acquired = await store.acquireVoiceSlot(record, limits);
  switch (acquired.kind) {
    case 'PROFILE_INCOMPLETE':
      throw new ApiError('PROFILE_COMPLETION_REQUIRED', '/profile/completion');
    case 'QUOTA_EXHAUSTED':
      throw new ApiError('VOICE_QUOTA_EXHAUSTED');
    case 'SLOT_HELD':
      throw new ApiError('VOICE_SLOT_HELD');
    case 'CONCURRENCY':
    case 'RETRIES_EXHAUSTED':
      throw new ApiError('VOICE_CONCURRENCY', undefined, { retryAfterSeconds: 2 });
    case 'ACQUIRED':
      return acquired;
  }
}

export class IntakeService {
  constructor(private readonly deps: IntakeServiceDeps) {}

  private async gate(applicantId: string): Promise<ApplicantGate> {
    const gate = await this.deps.store.readGate(applicantId);
    if (gate === undefined) throw new ApiError('UNAUTHENTICATED');
    if (!gate.profileCompleted || gate.minorAckRequiredButMissing) {
      throw new ApiError('PROFILE_COMPLETION_REQUIRED', '/profile/completion');
    }
    return gate;
  }

  private async ownSession(applicantId: string, sessionId: string): Promise<SessionRow> {
    const s = await this.deps.store.findSession(applicantId, sessionId);
    if (s === undefined) throw new ApiError('NOT_FOUND'); // ADR-026: foreign or unknown -> 404
    return s;
  }

  async intentRoute(applicantId: string, taps: IntentRouteRequest) {
    const gate = await this.gate(applicantId);
    const quota = await this.deps.store.readQuota(applicantId);
    const decision = decideIntentRoute(taps, {
      utmClass: gate.utmClass,
      coldTrafficMode: this.deps.config.coldTrafficMode,
      quota: quota === undefined ? { allowed: false } : decideVoiceCall(quota),
      voiceAvailable: this.deps.voicePolicy.isAvailable(),
    });
    return { route: decision.route, reason: decision.reason };
  }

  async startSession(applicantId: string, request: StartSessionRequest, clientIp: string | undefined) {
    if (request.ai_disclosure_acknowledged !== true) throw new ApiError('AI_DISCLOSURE_REQUIRED');
    if (
      !(await this.deps.bot.verify({
        token: request.turnstile_token,
        remoteIp: clientIp,
        action: 'intake_session',
      }))
    ) {
      throw new ApiError('TURNSTILE_FAILED');
    }
    const gate = await this.gate(applicantId);
    if (
      request.modality === 'VOICE' &&
      coldTrafficBlocksVoice(this.deps.config.coldTrafficMode, gate.utmClass)
    ) {
      // MEDIUM-2: CB-01 is enforced here, not only advised by the intent router
      throw new ApiError('STATE_CONFLICT', 'CHAT_REDIRECT:COLD_TRAFFIC_CHAT_ONLY');
    }
    const disclosure = decideDisclosure(
      {
        modality: request.modality,
        language: request.language,
        storeAudioRequested: request.store_audio,
        disclosureSha256: request.disclosure_copy_sha256,
        uzbekistan: isUzbekistan(gate.citizenshipCountry, gate.residenceCountry),
      },
      (locale, key) => copySha256(locale, key),
    );
    if (!disclosure.ok)
      throw new ApiError('AI_DISCLOSURE_REQUIRED', 'disclosure_copy_sha256 does not match the banner');
    const sessionId = this.deps.ids.next();
    const record: NewSessionRecord = {
      id: sessionId,
      applicantId,
      modality: disclosure.modality,
      language: request.language,
      disclosureSha256: copySha256(request.language, disclosure.disclosureKey),
      storeAudio: disclosure.storeAudio,
      profile: disclosure.profile,
      consents: disclosure.consents.map((c) => ({
        ...c,
        copySha256: copySha256(request.language, c.copyKey),
        locale: request.language,
      })),
    };
    const firstName = gate.fullNameLatin?.trim().split(/\s+/)[0] ?? '';

    if (disclosure.modality === 'TEXT_CHAT') {
      const inherited = await this.deps.store.chatInheritance(applicantId);
      const created = await this.deps.store.createChatSession(
        record,
        CHAT_LIMITS.maxSessionsPerDay,
        inherited.sessions,
      );
      if (created === 'DAILY_SESSION_CAP') throw new ApiError('RATE_LIMITED', 'CHAT_DAILY_SESSION_CAP');
      return {
        status: 201 as const,
        body: {
          session_id: sessionId,
          opening_line: renderCopy(
            request.language,
            'intake.chat.opening_line',
            { first_name: firstName },
            { escape: 'none' },
          ),
        },
      };
    }

    if (!this.deps.voicePolicy.isAvailable()) throw new ApiError('VOICE_UNAVAILABLE');
    const acquired = await acquireVoiceSlot(this.deps.store, record, {
      maxConcurrent: Math.min(this.deps.config.maxConcurrent, this.deps.config.planConcurrency),
      slotTtlSeconds: SLOT_TTL_SECONDS,
    });
    // V1: personalisation goes to the vendor server-side only; the slot id is the server-side correlation the
    // vendor reports back on the conversation (never a value the client can omit or forge)
    const dynamicVariables = {
      first_name: firstName,
      preferred_language: gate.preferredLanguage,
      citizenship_country: gate.citizenshipCountry ?? '',
      active_season: this.deps.config.activeSeason,
    };
    let token: string;
    try {
      ({ conversationToken: token } = await this.deps.voice.mintConversationToken({
        profile: acquired.storedProfile,
        // MEDIUM-1: the call kind picks the fixed-duration vendor agent server-side (480 / 435 / 465 s)
        variant: acquired.callKind,
        correlationId: sessionId,
        dynamicVariables,
      }));
    } catch (error) {
      // compensation in the same request: the reservation is refunded, the student can retry immediately
      await this.deps.store.releaseAfterMintFailure(sessionId);
      if (error instanceof VoiceVendorError)
        throw new ApiError('DEPENDENCY_DEGRADED', 'voice provider unavailable');
      throw error;
    }
    return {
      status: 201 as const,
      body: {
        session_id: sessionId,
        conversation_token: token,
        voice_agent_profile: acquired.storedProfile,
        slot_expires_at: acquired.slotExpiresAt.toISOString(),
        voice_region: this.deps.voice.voiceRegion,
        // the cap of the fixed-duration agent this call runs on (480 / 435 / 465 s): the browser's timer never assumes 480
        max_duration_seconds: AGENT_VARIANT_SECONDS[acquired.callKind],
      },
    };
  }

  async chatTurn(applicantId: string, sessionId: string, text: string) {
    const session = await this.ownSession(applicantId, sessionId);
    if (session.modality === 'WEBRTC_VOICE') throw new ApiError('STATE_CONFLICT', 'not a chat session');
    if (session.status !== 'ACTIVE') throw new ApiError('STATE_CONFLICT', 'session is not active');
    const gate = await this.gate(applicantId);
    const ref = this.deps.opaqueAnchorRef(gate.identityAnchorHmac);
    const limit = await this.deps.rateLimit.hit(`intake-chat:${ref}`, CHAT_LIMITS.turnsPerMinute, 60);
    if (!limit.allowed) {
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: limit.retryAfterSeconds });
    }
    // C1: the turn index is a server-side row-locked counter; the client's key never shapes a budget
    const turnIdx = await this.deps.store.nextChatTurn(sessionId, CHAT_LIMITS.maxTurnsPerSession);
    if (turnIdx === undefined) throw new ApiError('RATE_LIMITED', 'CHAT_TURN_CAP');
    const dayKey = chatBudgetKey(ref, this.deps.clock.now().toISOString().slice(0, 10));
    const reserved = CHAT_LIMITS.perTurnReserveUsd;
    // Item 1: spend of a deleted account with the same anchor / email today lowers today's ceiling
    const inherited = await this.deps.store.chatInheritance(applicantId);
    const ceiling = CHAT_LIMITS.dailyUsdPerApplicant - inherited.spendUsd;
    if (!(await this.deps.chatBudget.reserve(dayKey, CHAT_LIMITS.dailyUsdPerApplicant, reserved, ceiling))) {
      throw new ApiError('RATE_LIMITED', 'CHAT_DAILY_BUDGET');
    }
    const current = slotMap(await this.deps.store.listSlots(applicantId));
    const callKey = `chat:${sessionId}:${turnIdx}`;
    let out: Awaited<ReturnType<IntakeChatPort['turn']>>;
    try {
      out = await this.deps.chat.turn({
        language: session.language,
        currentSlots: current,
        text,
        idempotencyKey: callKey,
        callKey,
      });
    } catch (error) {
      await this.deps.chatBudget.settle(dayKey, reserved, reserved);
      throw error;
    }
    await this.deps.chatBudget.settle(dayKey, reserved, out?.costUsd ?? 0);
    if (out === undefined) throw new ApiError('DEPENDENCY_DEGRADED', 'intake assistant unavailable');
    const { valid, rejected } = validatePatches(out.patches);
    if (valid.length > 0) await this.deps.store.upsertSlots(applicantId, sessionId, valid, 'CHAT');
    const slots = await this.deps.store.listSlots(applicantId);
    // MEDIUM-7: an unsafe reply (foreign link, money, deadline) is withheld; the extracted slots still count
    const verdict = await this.deps.replyGuard.screen(out.reply);
    return {
      reply: verdict.ok ? out.reply : null,
      reply_withheld: verdict.ok ? null : verdict.reason,
      turn: turnIdx,
      slot_patches: valid.map((p) => ({ key: p.key, value: p.value })),
      rejected_patches: rejected,
      current_slots: slotView(slots),
      completeness_pct: completeness(slotMap(slots)).pct,
    };
  }

  async patchSlots(
    applicantId: string,
    sessionId: string,
    slots: ReadonlyArray<{ readonly key: SlotKey; readonly value: unknown }>,
  ) {
    const session = await this.ownSession(applicantId, sessionId);
    if (session.status === 'ABANDONED') throw new ApiError('STATE_CONFLICT', 'session was abandoned');
    await this.deps.store.upsertSlots(applicantId, sessionId, slots, 'USER_EDITED');
    const all = await this.deps.store.listSlots(applicantId);
    return { current_slots: slotView(all), completeness_pct: completeness(slotMap(all)).pct };
  }

  async complete(applicantId: string, sessionId: string) {
    const session = await this.ownSession(applicantId, sessionId);
    if (session.status !== 'ACTIVE') throw new ApiError('STATE_CONFLICT', 'session is not active');
    const gate = await this.gate(applicantId);
    const slots = slotMap(await this.deps.store.listSlots(applicantId));
    const done = completeness(slots);
    if (done.pct < COMPLETION_THRESHOLD_PCT || done.missing.length > 0) {
      throw new ApiError('VALIDATION_FAILED', `intake incomplete (${done.pct}%)`, {
        status: 422,
        fieldErrors: done.missing.map((k) => ({ path: `slots.${k}`, message: 'required' })),
      });
    }
    if (gate.dob === null || gate.citizenshipCountry === null || gate.residenceCountry === null) {
      throw new ApiError('PROFILE_COMPLETION_REQUIRED', '/profile/completion');
    }
    const profile = toAcademicProfile(slots);
    // $0 L1 + L2 (+ optional L3) evaluated before the write transaction; rows are persisted inside it
    const result = await this.deps.matcher.match(
      toMatchInput(profile, {
        dob: gate.dob,
        citizenshipCountry: gate.citizenshipCountry,
        residenceCountry: gate.residenceCountry,
      }),
    );
    const written = await this.deps.store.completeIntake({
      applicantId,
      sessionId,
      profile,
      completenessPct: done.pct,
      matches: result.matches,
    });
    this.deps.events?.emit(applicantId, 'intake_completed', { modality: session.modality.toLowerCase() });
    return {
      profile_status: 'PROFILE_READY',
      profile_version: written.profileVersion,
      match_count: written.matchCount,
    };
  }

  async sessionView(applicantId: string, sessionId: string) {
    const s = await this.ownSession(applicantId, sessionId);
    const slots = await this.deps.store.listSlots(applicantId);
    return {
      session_id: s.id,
      modality: s.modality,
      language: s.language,
      status: s.status,
      voice_agent_profile: s.profile,
      store_audio: s.storeAudio,
      current_slots: slotView(slots),
      completeness_pct: completeness(slotMap(slots)).pct,
    };
  }
}
