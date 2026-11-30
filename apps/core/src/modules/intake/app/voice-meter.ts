import type { VoiceAgentPort } from '@prometheus/infra-ports';
import { VOICE_CALL_CAP_USD, VOICE_LLM_CEILING_USD, usd6, voicePlatformUsd } from '../domain/voice-rules.js';
import type { IntakeStore } from './ports.js';

export type StructuredLog = (event: Record<string, unknown>) => void;

export interface MeterOutcome {
  readonly callCostUsd: number;
  readonly budgetBreached: boolean;
}

/**
 * Voice cost metering into `econ.ai_usage_ledger` (GR-CB-008; ENG-01 §1: every call is metered). One ledger key per
 * call (`voice:<slot>` or `voice:unattributed:<conversation>`); rows are idempotent per `${callKey}:platform` /
 * `${callKey}:llm`, so a re-executed step or a replayed webhook never double-meters. A call total above $0.79
 * raises the P1 `VOICE_CALL_BUDGET_BREACH`.
 */
export class VoiceMeter {
  constructor(
    private readonly store: IntakeStore,
    private readonly voice: VoiceAgentPort,
    private readonly log: StructuredLog,
  ) {}

  /**
   * Platform cost: duration / 60 x the `econ.rate_card` VOICE_MINUTE rate. `RESERVATION` (B1 / ENG-T4 5(b)) books a
   * reservation as spend when no measurement can ever arrive (e.g. no vendor conversation exists).
   */
  async platform(
    callKey: string,
    durationSeconds: number,
    costBasis: 'MEASURED' | 'RESERVATION' = 'MEASURED',
  ): Promise<MeterOutcome> {
    const rate = await this.store.voiceMinuteRate();
    const total = await this.store.meterVoice(callKey, [
      {
        idempotencyKey: `${callKey}:platform`,
        callKey,
        provider: this.voice.ledgerProvider,
        family: this.voice.ledgerFamily,
        modelOrSku: 'agents-standard',
        costUsd: voicePlatformUsd(durationSeconds, rate),
        latencyMs: Math.round(Math.max(0, durationSeconds) * 1000),
        costBasis,
      },
    ]);
    return this.budgetCheck(callKey, total);
  }

  /** Vendor-reported conversation LLM cost (no row when unknown or zero). */
  async llm(callKey: string, llmCostUsd: number): Promise<MeterOutcome> {
    const total = await this.store.meterVoice(
      callKey,
      llmCostUsd > 0
        ? [
            {
              idempotencyKey: `${callKey}:llm`,
              callKey,
              provider: this.voice.ledgerProvider,
              family: this.voice.ledgerFamily,
              modelOrSku: 'agents-standard:llm',
              costUsd: usd6(llmCostUsd),
              latencyMs: 0,
              costBasis: 'MEASURED' as const,
            },
          ]
        : [],
    );
    // ENG-T4 Q2: the agent LLM alone must stay within $0.15 per call (pre-call allowlist + this post-call check)
    if (llmCostUsd > VOICE_LLM_CEILING_USD) {
      this.log({ event: 'VOICE_LLM_BUDGET_BREACH', severity: 'P1', callKey, llmCostUsd });
    }
    return this.budgetCheck(callKey, total);
  }

  private budgetCheck(callKey: string, total: number): MeterOutcome {
    const budgetBreached = total > VOICE_CALL_CAP_USD;
    if (budgetBreached)
      this.log({ event: 'VOICE_CALL_BUDGET_BREACH', severity: 'P1', callKey, totalUsd: total });
    return { callCostUsd: total, budgetBreached };
  }
}
