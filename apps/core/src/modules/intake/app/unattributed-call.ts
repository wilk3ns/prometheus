import { unattributedCallKey } from '../domain/voice-rules.js';
import type { UnattributedReason } from './voice-attribution.js';
import type { IntakeStore, PostCallWorkflowPort } from './ports.js';
import type { StructuredLog, VoiceMeter } from './voice-meter.js';

/**
 * Fail-closed settlement of a conversation that cannot be attributed to its own slot (T3 cycle-2 HIGH). The HMAC
 * (post-call) or the vendor listing (sweeper) proves it ran on our workspace, so it is OUR cost:
 *  1. `econ.call_budget` `voice:unattributed:<conversation>` is opened and, on a SLOT_MISMATCH, the slot's applicant
 *     is charged one extra full call (same transaction, idempotent);
 *  2. its duration (and any vendor-reported LLM cost) is metered under that key;
 *  3. a durable vendor purge of the conversation is enqueued (retention unknown: deleted whatever the profile);
 *  4. the P1 `VOICE_UNATTRIBUTED_CONVERSATION` is raised.
 * Every step is idempotent, so a replayed webhook or a crash mid-way converges. Opaque ids and numbers only.
 */
export interface UnattributedCall {
  readonly conversationId: string;
  readonly reason: UnattributedReason;
  readonly durationSeconds: number;
  readonly llmCostUsd: number | undefined;
  readonly mismatchedSlotId: string | undefined;
}

export interface UnattributedSettlement {
  readonly callKey: string;
  readonly callCostUsd: number;
  readonly extraCallCharged: boolean;
}

export class UnattributedCalls {
  constructor(
    private readonly store: IntakeStore,
    private readonly meter: VoiceMeter,
    private readonly workflow: PostCallWorkflowPort,
    private readonly log: StructuredLog,
  ) {}

  async settle(call: UnattributedCall): Promise<UnattributedSettlement> {
    const callKey = unattributedCallKey(call.conversationId);
    const opened = await this.store.openUnattributedCall(call.conversationId, call.mismatchedSlotId);
    await this.meter.platform(callKey, call.durationSeconds);
    const metered = await this.meter.llm(callKey, call.llmCostUsd ?? 0);
    await this.workflow.enqueueVendorPurge(
      { kind: 'CONVERSATION', conversationId: call.conversationId },
      'unattributed',
    );
    this.log({
      event: 'VOICE_UNATTRIBUTED_CONVERSATION',
      severity: 'P1',
      conversationId: call.conversationId,
      reason: call.reason,
      callKey,
      callCostUsd: metered.callCostUsd,
      extraCallCharged: opened.extraCallCharged,
      replay: !opened.firstSeen,
    });
    return { callKey, callCostUsd: metered.callCostUsd, extraCallCharged: opened.extraCallCharged };
  }
}
