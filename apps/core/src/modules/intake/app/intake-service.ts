import {
  ApiError,
  type ApplicantMatchInput,
  type IntentRouteRequest,
  type MatchResult,
  type SlotKey,
  type StartSessionRequest,
} from '@prometheus/contracts';
import { copySha256, renderCopy } from '@prometheus/copy';
import { VoiceVendorError, type BotProtectionPort, type VoiceAgentPort } from '@prometheus/infra-ports';
import type { IdGen } from '@prometheus/kernel';
import {
  completeness,
  toAcademicProfile,
  toMatchInput,
  validatePatches,
  type SlotMap,
} from '../domain/slots.js';
import {
  SLOT_TTL_SECONDS,
  decideDisclosure,
  decideIntentRoute,
  decideVoiceCall,
  isUzbekistan,
  type ColdTrafficMode,
} from '../domain/voice-rules.js';
import type {
  ApplicantGate,
  IntakeChatPort,
  IntakeStore,
  NewSessionRecord,
  SessionRow,
  SlotAcquisition,
  StoredSlot,
} from './ports.js';
import type { SessionRefSigner } from './session-ref.js';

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

export interface IntakeServiceDeps {
  readonly store: IntakeStore;
  readonly chat: IntakeChatPort;
  readonly matcher: Matcher;
  readonly bot: BotProtectionPort;
  readonly voice: VoiceAgentPort;
  readonly sessionRef: SessionRefSigner;
  readonly ids: IdGen;
  readonly config: IntakeConfig;
}

export const COMPLETION_THRESHOLD_PCT = 90;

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
      await this.deps.store.createChatSession(record);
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

    const acquired = await acquireVoiceSlot(this.deps.store, record, {
      maxConcurrent: Math.min(this.deps.config.maxConcurrent, this.deps.config.planConcurrency),
      slotTtlSeconds: SLOT_TTL_SECONDS,
    });
    const dynamicVariables = {
      first_name: firstName,
      preferred_language: gate.preferredLanguage,
      citizenship_country: gate.citizenshipCountry ?? '',
      active_season: this.deps.config.activeSeason,
      session_ref: this.deps.sessionRef.sign(sessionId),
    };
    let token: string;
    try {
      ({ conversationToken: token } = await this.deps.voice.mintConversationToken({
        profile: acquired.storedProfile,
        maxDurationSeconds: acquired.maxDurationSeconds,
        dynamicVariables,
      }));
    } catch (error) {
      // compensation in the same request: the student can retry immediately (quota untouched)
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
        max_duration_seconds: acquired.maxDurationSeconds,
        dynamic_variables: dynamicVariables,
      },
    };
  }

  async chatTurn(applicantId: string, sessionId: string, text: string, turnKey: string) {
    const session = await this.ownSession(applicantId, sessionId);
    if (session.modality === 'WEBRTC_VOICE') throw new ApiError('STATE_CONFLICT', 'not a chat session');
    if (session.status !== 'ACTIVE') throw new ApiError('STATE_CONFLICT', 'session is not active');
    const current = slotMap(await this.deps.store.listSlots(applicantId));
    const out = await this.deps.chat.turn({
      language: session.language,
      currentSlots: current,
      text,
      idempotencyKey: `chat:${sessionId}:${turnKey}`,
      callKey: `chat:${sessionId}:${turnKey}`,
    });
    if (out === undefined) throw new ApiError('DEPENDENCY_DEGRADED', 'intake assistant unavailable');
    const { valid, rejected } = validatePatches(out.patches);
    if (valid.length > 0) await this.deps.store.upsertSlots(applicantId, sessionId, valid, 'CHAT');
    const slots = await this.deps.store.listSlots(applicantId);
    return {
      reply: out.reply,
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
