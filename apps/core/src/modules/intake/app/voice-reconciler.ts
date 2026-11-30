import type { VoiceAgentPort } from '@prometheus/infra-ports';
import type { ClockPort } from '@prometheus/kernel';
import type { IntakeStore, PostCallWorkflowPort } from './ports.js';

/**
 * Voice reconciler sweeper (T3 review V1 + HIGH-5), run periodically by the core process (`runOnce` is idempotent):
 *  1. every expired held slot is released as EXPIRED: its reserved call stays charged (a full call);
 *  2. every expired slot without a verified post-call, past the grace window, is reconciled through the VENDOR:
 *     the conversation is found by its server-side correlation id (our slot id) in the slot window, bound, and run
 *     through WF-11 in EXPIRED mode (charged >= the reservation, metered, NO_AUDIO verified and deleted). When the
 *     vendor has no such conversation the slot is closed as NO_VENDOR_CONVERSATION (still charged);
 *  3. NO_AUDIO conversations whose deletion was never confirmed (WF-11 exhausted its ~24 h of retries) are re-driven
 *     through a durable vendor purge, at most once per UTC day each.
 */
export interface ReconcilerConfig {
  /** Seconds after slot expiry before the sweeper reconciles (lets a late post-call webhook win). */
  readonly graceSeconds: number;
  /** Age (s) of an unconfirmed NO_AUDIO deletion before the sweeper re-drives it (> the WF-11 retry budget). */
  readonly redriveAfterSeconds: number;
}

export interface SweepReport {
  readonly expired: number;
  readonly reconciled: number;
  readonly withoutConversation: number;
  readonly redriven: number;
}

export class VoiceReconciler {
  constructor(
    private readonly store: IntakeStore,
    private readonly voice: VoiceAgentPort,
    private readonly workflow: PostCallWorkflowPort,
    private readonly clock: ClockPort,
    private readonly config: ReconcilerConfig,
  ) {}

  async runOnce(): Promise<SweepReport> {
    const expired = await this.store.expireStaleSlots();
    let reconciled = 0;
    let withoutConversation = 0;
    for (const slot of await this.store.unreconciledExpiredSlots(this.config.graceSeconds)) {
      let conversationId = slot.conversationId;
      if (conversationId === null) {
        const found = await this.voice.listConversations({
          profile: slot.profile,
          startedAfter: new Date(slot.acquiredAt.getTime() - 60_000),
          startedBefore: new Date(slot.expiresAt.getTime() + 60_000),
        });
        conversationId = found.find((c) => c.correlationId === slot.slotId)?.conversationId ?? null;
      }
      if (conversationId === null) {
        await this.store.markReconciledWithoutConversation(slot.slotId);
        withoutConversation += 1;
        continue;
      }
      const bound = await this.store.bindConversation(slot.slotId, conversationId);
      if (bound === 'MISMATCH') {
        await this.store.markReconciledWithoutConversation(slot.slotId);
        withoutConversation += 1;
        continue;
      }
      const facts = await this.voice.getConversationFacts(conversationId);
      const started = await this.workflow.start({
        conversationId,
        slotId: slot.slotId,
        // charged as a full call: the vendor duration counts only when it exceeds the reservation
        durationSeconds: Math.round(facts.durationSeconds ?? 0),
        endedReason: 'SWEPT_EXPIRED',
        mode: 'EXPIRED',
      });
      // the run is durable; the sweeper never waits on vendor retries
      started.result.catch(() => undefined);
      reconciled += 1;
    }
    const day = this.clock.now().toISOString().slice(0, 10);
    let redriven = 0;
    for (const conversationId of await this.store.pendingVendorDeletions(this.config.redriveAfterSeconds)) {
      await this.workflow.enqueueVendorPurge({ kind: 'CONVERSATION', conversationId }, day);
      redriven += 1;
    }
    return { expired, reconciled, withoutConversation, redriven };
  }
}
