import {
  VoiceVendorError,
  type ConversationSummary,
  type VoiceAgentPort,
  type VoiceAgentProfileName,
} from '@prometheus/infra-ports';
import type { ClockPort } from '@prometheus/kernel';
import { voiceCallKey } from '../domain/voice-rules.js';
import type { ExpiredSlot, IntakeStore, PostCallWorkflowPort } from './ports.js';
import type { UnattributedCalls } from './unattributed-call.js';
import type { StructuredLog, VoiceMeter } from './voice-meter.js';

/**
 * Voice reconciler sweeper (T3 review V1 + HIGH-5; cycle-2 HIGH + MEDIUM-2), run periodically by the core process
 * (`runOnce` is idempotent):
 *  1. every expired held slot is released as EXPIRED: its reserved call stays charged (a full call);
 *  2. every expired slot without a verified post-call, past the grace window, is reconciled through the VENDOR.
 *     Unbound slots are located in ONE paginated listing per profile over the union of their windows, and each
 *     listed conversation's correlation is resolved once per sweep (MEDIUM-2). Then, per slot:
 *       - a conversation is found: bound and run through WF-11 in EXPIRED mode (charged >= the reservation,
 *         metered, NO_AUDIO verified and deleted); any FURTHER conversation started with the same token is settled
 *         as unattributed (metered, purged, P1, one extra call charged);
 *       - none is found: the RESERVATION is metered (never zeroed silently) and the slot closed as
 *         NO_VENDOR_CONVERSATION with the P1 `VOICE_NO_VENDOR_CONVERSATION`;
 *       - the listing failed: the slot is left for the next sweep (never closed on a partial view);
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
  readonly extraConversations: number;
  readonly deferred: number;
  readonly redriven: number;
}

export interface ReconcilerDeps {
  readonly store: IntakeStore;
  readonly voice: VoiceAgentPort;
  readonly workflow: PostCallWorkflowPort;
  readonly meter: VoiceMeter;
  readonly unattributed: UnattributedCalls;
  readonly clock: ClockPort;
  readonly log: StructuredLog;
}

/** Listing margin around a slot window (vendor clock skew and call setup). */
const WINDOW_MARGIN_MS = 60_000;

export class VoiceReconciler {
  constructor(
    private readonly deps: ReconcilerDeps,
    private readonly config: ReconcilerConfig,
  ) {}

  /**
   * Conversation ids per slot id for the unbound slots (one listing per profile); slots of a profile whose listing
   * failed are absent from the map.
   */
  private async locate(unbound: readonly ExpiredSlot[]): Promise<Map<string, string[]>> {
    const located = new Map<string, string[]>();
    const byProfile = new Map<VoiceAgentProfileName, ExpiredSlot[]>();
    for (const slot of unbound) byProfile.set(slot.profile, [...(byProfile.get(slot.profile) ?? []), slot]);
    for (const [profile, slots] of byProfile) {
      const after = Math.min(...slots.map((s) => s.acquiredAt.getTime())) - WINDOW_MARGIN_MS;
      const before = Math.max(...slots.map((s) => s.expiresAt.getTime())) + WINDOW_MARGIN_MS;
      let listed: ConversationSummary[];
      try {
        listed = await this.deps.voice.listConversations({
          profile,
          startedAfter: new Date(after),
          startedBefore: new Date(before),
        });
      } catch (error) {
        if (!(error instanceof VoiceVendorError)) throw error;
        this.deps.log({
          event: 'VOICE_SWEEP_LISTING_FAILED',
          severity: 'P2',
          profile,
          deferred: slots.length,
        });
        continue;
      }
      const byCorrelation = new Map<string, string[]>();
      for (const c of listed) {
        if (c.correlationId === undefined) continue;
        byCorrelation.set(c.correlationId, [...(byCorrelation.get(c.correlationId) ?? []), c.conversationId]);
      }
      for (const slot of slots) located.set(slot.slotId, byCorrelation.get(slot.slotId) ?? []);
    }
    return located;
  }

  /** No vendor conversation: the reservation is metered first (idempotent), then the slot is closed. */
  private async closeWithoutConversation(slot: ExpiredSlot): Promise<void> {
    const metered = await this.deps.meter.platform(voiceCallKey(slot.slotId), slot.reservedSeconds);
    await this.deps.store.markReconciledWithoutConversation(slot.slotId);
    this.deps.log({
      event: 'VOICE_NO_VENDOR_CONVERSATION',
      severity: 'P1',
      slotId: slot.slotId,
      reservedSeconds: slot.reservedSeconds,
      callCostUsd: metered.callCostUsd,
    });
  }

  async runOnce(): Promise<SweepReport> {
    const { store, voice, workflow, unattributed, clock } = this.deps;
    const expired = await store.expireStaleSlots();
    const slots = await store.unreconciledExpiredSlots(this.config.graceSeconds);
    const located = await this.locate(slots.filter((s) => s.conversationId === null));
    let reconciled = 0;
    let withoutConversation = 0;
    let extraConversations = 0;
    let deferred = 0;
    for (const slot of slots) {
      const conversations = slot.conversationId === null ? located.get(slot.slotId) : [slot.conversationId];
      if (conversations === undefined) {
        deferred += 1;
        continue;
      }
      const [primary, ...extras] = conversations;
      if (primary === undefined) {
        await this.closeWithoutConversation(slot);
        withoutConversation += 1;
        continue;
      }
      const bound = await store.bindConversation(slot.slotId, primary);
      if (bound === 'MISMATCH' || bound === 'INACTIVE') {
        // bound concurrently (or abandoned) since the read: the next sweep sees the bound conversation
        deferred += 1;
        continue;
      }
      const facts = await voice.getConversationFacts(primary);
      const started = await workflow.start({
        conversationId: primary,
        slotId: slot.slotId,
        // charged as a full call: the vendor duration counts only when it exceeds the reservation
        durationSeconds: Math.round(facts.durationSeconds ?? 0),
        endedReason: 'SWEPT_EXPIRED',
        mode: 'EXPIRED',
      });
      // the run is durable; the sweeper never waits on vendor retries
      started.result.catch(() => undefined);
      reconciled += 1;
      for (const extra of extras) {
        const extraFacts = await voice.getConversationFacts(extra);
        await unattributed.settle({
          conversationId: extra,
          reason: 'SLOT_MISMATCH',
          durationSeconds: Math.round(extraFacts.durationSeconds ?? slot.reservedSeconds),
          llmCostUsd: extraFacts.llmCostUsd,
          mismatchedSlotId: slot.slotId,
        });
        extraConversations += 1;
      }
    }
    const day = clock.now().toISOString().slice(0, 10);
    let redriven = 0;
    for (const conversationId of await store.pendingVendorDeletions(this.config.redriveAfterSeconds)) {
      await workflow.enqueueVendorPurge({ kind: 'CONVERSATION', conversationId }, day);
      redriven += 1;
    }
    return { expired, reconciled, withoutConversation, extraConversations, deferred, redriven };
  }
}
