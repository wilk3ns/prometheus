import type { Locale, ProgramMatch, SlotKey, VoiceAgentProfile } from '@prometheus/contracts';
import type { AcademicProfileValues, SlotMap } from '../domain/slots.js';
import type { ConsentToLog, QuotaState } from '../domain/voice-rules.js';

/** Ports of the intake module (implemented in ../infra over the app_core connection / ModelRouter / DBOS). */

export interface ApplicantGate {
  readonly applicantId: string;
  readonly profileCompleted: boolean;
  readonly minorAckRequiredButMissing: boolean;
  readonly dob: string | null;
  readonly citizenshipCountry: string | null;
  readonly residenceCountry: string | null;
  readonly identityAnchorHmac: string;
  readonly fullNameLatin: string | null;
  readonly preferredLanguage: Locale;
  readonly utmClass: string | undefined;
}

export interface SessionConsent extends ConsentToLog {
  readonly copySha256: string;
  readonly locale: Locale;
}

export interface NewSessionRecord {
  readonly id: string;
  readonly applicantId: string;
  readonly modality: 'TEXT_CHAT' | 'WEBRTC_VOICE';
  readonly language: Locale;
  readonly disclosureSha256: string;
  readonly storeAudio: boolean;
  readonly profile: VoiceAgentProfile;
  readonly consents: readonly SessionConsent[];
}

export type SlotAcquisition =
  | {
      readonly kind: 'ACQUIRED';
      readonly slotExpiresAt: Date;
      readonly maxDurationSeconds: number;
      readonly storedProfile: VoiceAgentProfile;
    }
  | { readonly kind: 'PROFILE_INCOMPLETE' }
  | { readonly kind: 'QUOTA_EXHAUSTED' }
  | { readonly kind: 'CONCURRENCY' }
  | { readonly kind: 'SLOT_HELD' }
  | { readonly kind: 'RETRIES_EXHAUSTED' };

export interface SessionRow {
  readonly id: string;
  readonly applicantId: string;
  readonly modality: 'WEBRTC_VOICE' | 'TEXT_CHAT' | 'HYBRID';
  readonly language: Locale;
  readonly status: 'ACTIVE' | 'COMPLETED' | 'ABANDONED';
  readonly profile: VoiceAgentProfile;
  readonly storeAudio: boolean;
  readonly providerConversationId: string | null;
  readonly durationSeconds: number | null;
  readonly slotActive: boolean;
}

export type BindOutcome = 'BOUND' | 'ALREADY_BOUND' | 'MISMATCH' | 'INACTIVE';

export interface StoredSlot {
  readonly key: SlotKey;
  readonly value: unknown;
  readonly source: 'STT' | 'CHAT' | 'USER_EDITED';
}

export interface CompletionResult {
  readonly profileVersion: number;
  readonly matchCount: number;
}

export interface PostCallApplied {
  /** False when this conversation's post-call was already applied (idempotent re-execution). */
  readonly applied: boolean;
  readonly sessionId: string;
  readonly applicantId: string;
  readonly profile: VoiceAgentProfile;
}

export interface VoiceLedgerRow {
  readonly idempotencyKey: string;
  readonly callKey: string;
  readonly provider: string;
  readonly family: 'replay' | 'elevenlabs';
  readonly modelOrSku: string;
  readonly costUsd: number;
  readonly latencyMs: number;
}

export interface IntakeStore {
  readGate(applicantId: string): Promise<ApplicantGate | undefined>;
  readQuota(applicantId: string): Promise<QuotaState | undefined>;
  createChatSession(record: NewSessionRecord): Promise<void>;
  /**
   * ENG-T3 §4.2 `acquireVoiceSlot`, SERIALIZABLE with bounded retries on 40001/40P01: gate re-assertion, lazy
   * expiry, quota lock + decision, global concurrency count, session + slot insert (slot id = session id).
   */
  acquireVoiceSlot(
    record: NewSessionRecord,
    limits: { readonly maxConcurrent: number; readonly slotTtlSeconds: number },
  ): Promise<SlotAcquisition>;
  /** Compensation for a failed vendor mint: releases the slot (`MINT_FAILED`) and abandons the session. */
  releaseAfterMintFailure(sessionId: string): Promise<void>;
  findSession(applicantId: string, sessionId: string): Promise<SessionRow | undefined>;
  findSessionById(sessionId: string): Promise<SessionRow | undefined>;
  /** Binds the vendor conversation id to an ACTIVE voice session whose slot is still held. */
  bindConversation(sessionId: string, conversationId: string): Promise<BindOutcome>;
  /** GR-AI-031: never overwrites a USER_EDITED value unless the new source is USER_EDITED too. */
  upsertSlots(
    applicantId: string,
    sessionId: string,
    slots: ReadonlyArray<{ readonly key: SlotKey; readonly value: unknown }>,
    source: 'STT' | 'CHAT' | 'USER_EDITED',
  ): Promise<void>;
  listSlots(applicantId: string): Promise<StoredSlot[]>;
  /**
   * One transaction: academic_profile upsert (profile_version + 1), session COMPLETED, eligibility matches,
   * applicant -> PROFILE_READY (unless ACTIVE_APPLICANT).
   */
  completeIntake(args: {
    readonly applicantId: string;
    readonly sessionId: string;
    readonly profile: AcademicProfileValues;
    readonly completenessPct: number;
    readonly matches: readonly ProgramMatch[];
  }): Promise<CompletionResult>;
  /** WF-11 step 1 (one transaction, idempotent on `duration_seconds IS NULL`). */
  applyPostCall(sessionId: string, durationSeconds: number, endedReason: string): Promise<PostCallApplied>;
  recordVendorAudio(
    sessionId: string,
    facts: { readonly present: boolean; readonly deleted: boolean },
  ): Promise<void>;
  /** USD per minute of `elevenlabs` / `agents-standard` from `econ.rate_card` (latest valid row). */
  voiceMinuteRate(): Promise<number>;
  meterVoice(rows: readonly VoiceLedgerRow[]): Promise<number>;
  /** Vendor conversations of an applicant that were not confirmed deleted (U-2 cleanup hook). */
  undeletedConversations(applicantId: string): Promise<string[]>;
}

export interface ChatTurnOutput {
  readonly reply: string;
  readonly patches: ReadonlyArray<{ readonly key: string; readonly value: unknown }>;
  readonly costUsd: number;
}

/** RTE-intake.chat through the ModelRouter (APPLICANT_PII, untrusted text fenced). */
export interface IntakeChatPort {
  turn(args: {
    readonly language: Locale;
    readonly currentSlots: SlotMap;
    readonly text: string;
    readonly idempotencyKey: string;
    readonly callKey: string;
  }): Promise<ChatTurnOutput | undefined>;
}

/** RTE-intake.extract_slots: post-call transcript fallback when the vendor sent no Data Collection results. */
export interface SlotExtractorPort {
  extract(args: {
    readonly transcript: string;
    readonly idempotencyKey: string;
  }): Promise<ReadonlyArray<{ readonly key: string; readonly value: unknown }> | undefined>;
}

/** Durable WF-11 starter (single-flight id `voice-post-call:${conversation_id}`). */
export interface PostCallWorkflowPort {
  start(args: {
    readonly conversationId: string;
    readonly sessionId: string;
    readonly durationSeconds: number;
    readonly endedReason: string;
  }): Promise<PostCallSummary>;
}

export interface PostCallSummary {
  readonly workflowId: string;
  readonly applied: boolean;
  readonly vendorAudioPresent: boolean | null;
  readonly vendorDeleted: boolean | null;
  readonly callCostUsd: number;
  readonly budgetBreached: boolean;
}
