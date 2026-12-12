import type { VoiceAgentPort, VoiceAgentProfileName } from '@prometheus/infra-ports';
import { voiceCallKey } from '../domain/voice-rules.js';
import type { EndedReason, IntakeStore, PostCallApplied, ReconcileMode } from './ports.js';
import type { MeterOutcome, StructuredLog, VoiceMeter } from './voice-meter.js';

/** The narrow faces of the collaborators the post-call steps use (a test or another adapter supplies just these). */
export type PostCallStore = Pick<IntakeStore, 'applyPostCall' | 'recordVendorAudio'>;
export type PostCallMeter = Pick<VoiceMeter, 'platform' | 'llm'>;
export type PostCallVoice = Pick<
  VoiceAgentPort,
  'getConversationFacts' | 'deleteConversation' | 'listConversations'
>;

/**
 * Step bodies of the durable voice workflows (ENG-T3 §4.4; T3 review V1 / HIGH-4 / HIGH-5). Each step is
 * idempotent, so a re-executed step after a crash never double-charges quota or double-meters cost:
 *  1. reconcile: release the slot, record the raw duration, reconcile the reserved call (VERIFIED: actual seconds,
 *     EXPIRED: full call), release the USD reservation;
 *  2. meter the platform cost FIRST (duration / 60 x the `econ.rate_card` VOICE_MINUTE rate), so a vendor outage
 *     can never lose the spend;
 *  3. NO_AUDIO: verify the vendor holds no audio, delete the conversation, re-check it is gone, record it
 *     (retried by the workflow with long backoff);
 *  4. meter the vendor-reported LLM cost and flag `VOICE_CALL_BUDGET_BREACH` (P1) above $0.79 (GR-CB-008).
 * Slot reconciliation (spec step 2) runs in the verified webhook request before the workflow starts. Every input
 * and output is an opaque id or a number: no applicant data is ever checkpointed in `dbos_core`.
 */
export interface VendorAudioOutcome {
  readonly audioPresent: boolean;
  readonly llmCostUsd: number;
}

export class VendorDeletionIncompleteError extends Error {
  override readonly name = 'VendorDeletionIncompleteError';
}

export class PostCallSteps {
  constructor(
    private readonly store: PostCallStore,
    private readonly voice: PostCallVoice,
    private readonly meter: PostCallMeter,
    private readonly log: StructuredLog,
  ) {}

  reconcile(
    slotId: string,
    durationSeconds: number,
    endedReason: EndedReason,
    mode: ReconcileMode,
  ): Promise<PostCallApplied> {
    return this.store.applyPostCall(slotId, durationSeconds, endedReason, mode);
  }

  meterPlatform(slotId: string, durationSeconds: number): Promise<MeterOutcome> {
    return this.meter.platform(voiceCallKey(slotId), durationSeconds);
  }

  meterLlm(slotId: string, llmCostUsd: number): Promise<MeterOutcome> {
    return this.meter.llm(voiceCallKey(slotId), llmCostUsd);
  }

  /**
   * One deletion attempt (NO_AUDIO): facts -> delete -> re-check gone -> record. QA_AUDIO_30D conversations are kept
   * by the vendor for 30 days, so only their LLM cost is read. Throws while the vendor still holds the conversation.
   */
  async verifyAndDelete(conversationId: string, profile: VoiceAgentProfileName): Promise<VendorAudioOutcome> {
    const facts = await this.voice.getConversationFacts(conversationId);
    const llmCostUsd = facts.llmCostUsd ?? 0;
    if (profile !== 'NO_AUDIO') return { audioPresent: facts.found && facts.hasAudio, llmCostUsd };
    const audioPresent = facts.found && facts.hasAudio;
    if (audioPresent) this.log({ event: 'VOICE_NO_AUDIO_VIOLATION', severity: 'P1', conversationId });
    if (facts.found) await this.voice.deleteConversation(conversationId);
    const after = await this.voice.getConversationFacts(conversationId);
    if (after.found) throw new VendorDeletionIncompleteError(`conversation ${conversationId} still present`);
    await this.store.recordVendorAudio(conversationId, { present: audioPresent, deleted: true });
    return { audioPresent, llmCostUsd };
  }

  /** U-2 / sweeper: the vendor conversation of a slot, found by its server-side correlation id in the slot window. */
  async findConversationForSlot(target: {
    readonly slotId: string;
    readonly profile: VoiceAgentProfileName;
    readonly acquiredAt: string;
    readonly expiresAt: string;
  }): Promise<string | null> {
    const found = await this.voice.listConversations({
      profile: target.profile,
      startedAfter: new Date(Date.parse(target.acquiredAt) - 60_000),
      startedBefore: new Date(Date.parse(target.expiresAt) + 60_000),
    });
    return found.find((c) => c.correlationId === target.slotId)?.conversationId ?? null;
  }

  /** Purge deletion (U-2): delete whatever the vendor holds, whatever the profile. */
  async deleteUnconditionally(conversationId: string): Promise<void> {
    await this.voice.deleteConversation(conversationId);
    if ((await this.voice.getConversationFacts(conversationId)).found) {
      throw new VendorDeletionIncompleteError(`conversation ${conversationId} still present`);
    }
    await this.store.recordVendorAudio(conversationId, { present: false, deleted: true });
  }

  alertDeletionFailed(conversationId: string, attempts: number): void {
    this.log({ event: 'VOICE_VENDOR_DELETE_FAILED', severity: 'P1', conversationId, attempts });
  }
}
