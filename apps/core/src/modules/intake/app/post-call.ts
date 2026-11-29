import type { VoiceAgentPort } from '@prometheus/infra-ports';
import type { IntakeStore, PostCallApplied } from './ports.js';

/**
 * The step bodies of durable WF-11 `voice-post-call:${conversation_id}` (ENG-T3 §4.4). Each step is idempotent so a
 * re-executed step after a crash never double-charges quota or double-meters cost:
 *  1. release the voice slot (POST_CALL), record raw duration, update the quota with the B5 LEAST clamp;
 *  3. NO_AUDIO: verify the vendor holds no audio, delete the conversation (retried), re-check it is gone, record;
 *  4. meter VOICE cost (duration / 60 x the `econ.rate_card` VOICE_MINUTE rate, plus any vendor-reported LLM cost)
 *     and flag `VOICE_CALL_BUDGET_BREACH` (P1) above $0.79 (GR-CB-008).
 * Step 2 (slot reconciliation) runs in the verified webhook request before the workflow starts, so no applicant
 * data is ever persisted as a workflow input in `dbos_core` (U-2 erasure stays complete).
 */
export const VOICE_CALL_BUDGET_USD = 0.79;

export interface VendorAudioOutcome {
  readonly checked: boolean;
  readonly audioPresent: boolean | null;
  readonly deleted: boolean | null;
  readonly llmCostUsd: number;
}

export interface MeterOutcome {
  readonly callCostUsd: number;
  readonly budgetBreached: boolean;
}

export class VendorDeletionIncompleteError extends Error {
  override readonly name = 'VendorDeletionIncompleteError';
}

/** Rounds UP to the 6-decimal econ precision, ignoring binary floating-point noise below 1e-9 USD. */
function usd6(n: number): number {
  return Math.ceil(n * 1_000_000 - 1e-3) / 1_000_000;
}

export class PostCallSteps {
  constructor(
    private readonly store: IntakeStore,
    private readonly voice: VoiceAgentPort,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  release(sessionId: string, durationSeconds: number, endedReason: string): Promise<PostCallApplied> {
    return this.store.applyPostCall(sessionId, durationSeconds, endedReason);
  }

  /** Step 3 (+ vendor LLM cost lookup). Throws while the vendor still holds the conversation (DBOS retries). */
  async verifyAndDelete(sessionId: string, conversationId: string, profile: 'NO_AUDIO' | 'QA_AUDIO_30D') {
    const facts = await this.voice.getConversationFacts(conversationId);
    const llmCostUsd = facts.llmCostUsd ?? 0;
    if (profile !== 'NO_AUDIO') {
      return { checked: false, audioPresent: null, deleted: null, llmCostUsd } satisfies VendorAudioOutcome;
    }
    const audioPresent = facts.found && facts.hasAudio;
    if (audioPresent) {
      this.log({ event: 'VOICE_NO_AUDIO_VIOLATION', severity: 'P1', sessionId, conversationId });
    }
    if (facts.found) await this.voice.deleteConversation(conversationId);
    const after = await this.voice.getConversationFacts(conversationId);
    if (after.found) throw new VendorDeletionIncompleteError(`conversation ${conversationId} still present`);
    await this.store.recordVendorAudio(sessionId, { present: audioPresent, deleted: true });
    return { checked: true, audioPresent, deleted: true, llmCostUsd } satisfies VendorAudioOutcome;
  }

  async meter(
    sessionId: string,
    conversationId: string,
    durationSeconds: number,
    llmCostUsd: number,
  ): Promise<MeterOutcome> {
    const rate = await this.store.voiceMinuteRate();
    const platform = usd6((durationSeconds / 60) * rate);
    const callKey = `voice:${conversationId}`;
    const rows = [
      {
        idempotencyKey: `${callKey}:platform`,
        callKey,
        provider: this.voice.ledgerProvider,
        family: this.voice.ledgerFamily,
        modelOrSku: 'agents-standard',
        costUsd: platform,
        latencyMs: Math.round(durationSeconds * 1000),
      },
      ...(llmCostUsd > 0
        ? [
            {
              idempotencyKey: `${callKey}:llm`,
              callKey,
              provider: this.voice.ledgerProvider,
              family: this.voice.ledgerFamily,
              modelOrSku: 'agents-standard:llm',
              costUsd: usd6(llmCostUsd),
              latencyMs: 0,
            },
          ]
        : []),
    ];
    const total = await this.store.meterVoice(rows);
    const budgetBreached = total > VOICE_CALL_BUDGET_USD;
    if (budgetBreached) {
      this.log({
        event: 'VOICE_CALL_BUDGET_BREACH',
        severity: 'P1',
        sessionId,
        conversationId,
        totalUsd: total,
      });
    }
    return { callCostUsd: total, budgetBreached };
  }
}
