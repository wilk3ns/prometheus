import {
  VoiceVendorError,
  type ConversationFacts,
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
 * Voice reconciler (T3 V1 + HIGH-5; cycle-2 HIGH + MEDIUM-2; T4 carry-in A1-A3). Two INDEPENDENT jobs, each run by
 * the sweep with its own error isolation (A1), so a vendor error in one never stops the other or the credential /
 * tombstone purges:
 *
 * `reconcile()`:
 *  1. every expired held slot is released as EXPIRED: its reserved call stays charged (a full call);
 *  2. every expired slot without a reconciliation, past the grace window, is located through the VENDOR. Bound AND
 *     unbound slots are listed (A2: a bound-but-unreconciled slot is re-listed, so further conversations on its
 *     token survive a transient error; settlement is idempotent per conversation). Listings are bucketed per
 *     profile and hour, so one stale slot can never widen a window until every listing fails (T3 LOW-2);
 *  3. per slot, isolated (A1): a thrown error, a failed listing or a conversation the vendor does not yet report as
 *     terminal (A3) DEFERS the slot to the next sweep; a slot deferred `escalateAfterDeferrals` sweeps in a row
 *     raises the P1 `VOICE_SWEEP_SLOT_STUCK` (again every further N);
 *  4. a terminal conversation is bound, its extra conversations are settled as unattributed (metered, purged, P1,
 *     one extra call charged) BEFORE WF-11 starts in EXPIRED mode (so a settlement failure leaves the slot open for
 *     the next sweep); no conversation at all: the reservation is metered with cost basis RESERVATION (B1) and the
 *     slot closed (P1 `VOICE_NO_VENDOR_CONVERSATION`).
 *
 * `redriveDeletions()`: NO_AUDIO conversations whose deletion was never confirmed (WF-11 exhausted its ~24 h of
 * retries) are re-driven through a durable vendor purge, at most once per UTC day each.
 */
export interface ReconcilerConfig {
  /** Seconds after slot expiry before the sweeper reconciles (lets a late post-call webhook win). */
  readonly graceSeconds: number;
  /** Age (s) of an unconfirmed NO_AUDIO deletion before the sweeper re-drives it (> the WF-11 retry budget). */
  readonly redriveAfterSeconds: number;
  /** A1: consecutive deferrals of one slot before the P1 escalation (default 10 sweeps). */
  readonly escalateAfterDeferrals?: number;
}

export interface SweepReport {
  readonly expired: number;
  readonly reconciled: number;
  readonly withoutConversation: number;
  readonly extraConversations: number;
  readonly deferred: number;
  readonly escalated: number;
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
/** Listing bucket width: slots acquired in the same hour share one listing (T3 LOW-2). */
const BUCKET_MS = 3_600_000;

type SlotOutcome =
  | { readonly kind: 'RECONCILED'; readonly extras: number }
  | { readonly kind: 'WITHOUT_CONVERSATION' }
  | { readonly kind: 'DEFERRED'; readonly reason: string };

export class VoiceReconciler {
  /** A1: consecutive deferrals per slot (process-local; a restart only delays an escalation). */
  private readonly deferrals = new Map<string, number>();
  private readonly escalateAfter: number;

  constructor(
    private readonly deps: ReconcilerDeps,
    private readonly config: ReconcilerConfig,
  ) {
    this.escalateAfter = Math.max(1, config.escalateAfterDeferrals ?? 10);
  }

  /** Correlation -> conversation ids per listing bucket; buckets whose listing failed are absent. */
  private async locate(slots: readonly ExpiredSlot[]): Promise<Map<string, string[]>> {
    const located = new Map<string, string[]>();
    const buckets = new Map<string, { profile: VoiceAgentProfileName; slots: ExpiredSlot[] }>();
    for (const slot of slots) {
      const key = `${slot.profile}:${Math.floor(slot.acquiredAt.getTime() / BUCKET_MS)}`;
      const bucket = buckets.get(key) ?? { profile: slot.profile, slots: [] };
      bucket.slots.push(slot);
      buckets.set(key, bucket);
    }
    for (const { profile, slots: inBucket } of buckets.values()) {
      const after = Math.min(...inBucket.map((s) => s.acquiredAt.getTime())) - WINDOW_MARGIN_MS;
      const before = Math.max(...inBucket.map((s) => s.expiresAt.getTime())) + WINDOW_MARGIN_MS;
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
          deferred: inBucket.length,
        });
        continue;
      }
      const byCorrelation = new Map<string, string[]>();
      for (const c of listed) {
        if (c.correlationId === undefined) continue;
        byCorrelation.set(c.correlationId, [...(byCorrelation.get(c.correlationId) ?? []), c.conversationId]);
      }
      for (const slot of inBucket) located.set(slot.slotId, byCorrelation.get(slot.slotId) ?? []);
    }
    return located;
  }

  /** No vendor conversation: the reservation is metered first (B1: RESERVATION basis), then the slot is closed. */
  private async closeWithoutConversation(slot: ExpiredSlot): Promise<void> {
    const metered = await this.deps.meter.platform(
      voiceCallKey(slot.slotId),
      slot.reservedSeconds,
      'RESERVATION',
    );
    await this.deps.store.markReconciledWithoutConversation(slot.slotId);
    this.deps.log({
      event: 'VOICE_NO_VENDOR_CONVERSATION',
      severity: 'P1',
      slotId: slot.slotId,
      reservedSeconds: slot.reservedSeconds,
      callCostUsd: metered.callCostUsd,
    });
  }

  private async reconcileSlot(
    slot: ExpiredSlot,
    listed: readonly string[] | undefined,
  ): Promise<SlotOutcome> {
    const { store, voice, workflow, unattributed } = this.deps;
    if (listed === undefined) return { kind: 'DEFERRED', reason: 'LISTING_FAILED' };
    // A2: the bound conversation (if any) is primary; every other conversation on the token is an extra
    const conversations =
      slot.conversationId === null
        ? [...listed]
        : [slot.conversationId, ...listed.filter((c) => c !== slot.conversationId)];
    const [primary, ...extras] = conversations;
    if (primary === undefined) {
      await this.closeWithoutConversation(slot);
      return { kind: 'WITHOUT_CONVERSATION' };
    }
    // A3: never settle a call the vendor does not report as finished (unknown = still running)
    const facts = new Map<string, ConversationFacts>();
    for (const id of conversations) facts.set(id, await voice.getConversationFacts(id));
    if ([...facts.values()].some((f) => f.found && !f.terminal))
      return { kind: 'DEFERRED', reason: 'NON_TERMINAL' };

    if (slot.conversationId === null) {
      const bound = await store.bindConversation(slot.slotId, primary);
      // bound concurrently (or abandoned) since the read: the next sweep sees the bound conversation
      if (bound === 'MISMATCH' || bound === 'INACTIVE') return { kind: 'DEFERRED', reason: `BIND_${bound}` };
    }
    // extras first: a failure leaves the slot unreconciled, so the next sweep re-lists and retries (A2)
    for (const extra of extras) {
      await unattributed.settle({
        conversationId: extra,
        reason: 'SLOT_MISMATCH',
        durationSeconds: Math.round(facts.get(extra)?.durationSeconds ?? slot.reservedSeconds),
        llmCostUsd: facts.get(extra)?.llmCostUsd,
        mismatchedSlotId: slot.slotId,
      });
    }
    const started = await workflow.start({
      conversationId: primary,
      slotId: slot.slotId,
      // charged as a full call: the vendor duration counts only when it exceeds the reservation
      durationSeconds: Math.round(facts.get(primary)?.durationSeconds ?? 0),
      endedReason: 'SWEPT_EXPIRED',
      mode: 'EXPIRED',
    });
    // the run is durable; the sweeper never waits on vendor retries
    started.result.catch(() => undefined);
    return { kind: 'RECONCILED', extras: extras.length };
  }

  private defer(slotId: string, reason: string): boolean {
    const count = (this.deferrals.get(slotId) ?? 0) + 1;
    this.deferrals.set(slotId, count);
    if (count % this.escalateAfter !== 0) return false;
    this.deps.log({ event: 'VOICE_SWEEP_SLOT_STUCK', severity: 'P1', slotId, deferrals: count, reason });
    return true;
  }

  /** Reconciliation job (A1: one slot's failure never stops the others). */
  async reconcile(): Promise<SweepReport> {
    const { store } = this.deps;
    const expired = await store.expireOverdueSlots(this.config.graceSeconds);
    const slots = await store.unreconciledExpiredSlots(this.config.graceSeconds);
    const located = await this.locate(slots);
    let reconciled = 0;
    let withoutConversation = 0;
    let extraConversations = 0;
    let deferred = 0;
    let escalated = 0;
    for (const slot of slots) {
      let outcome: SlotOutcome;
      try {
        outcome = await this.reconcileSlot(slot, located.get(slot.slotId));
      } catch (error) {
        outcome = { kind: 'DEFERRED', reason: error instanceof Error ? `ERROR:${error.name}` : 'ERROR' };
      }
      switch (outcome.kind) {
        case 'DEFERRED':
          deferred += 1;
          if (this.defer(slot.slotId, outcome.reason)) escalated += 1;
          continue;
        case 'WITHOUT_CONVERSATION':
          withoutConversation += 1;
          break;
        case 'RECONCILED':
          reconciled += 1;
          extraConversations += outcome.extras;
          break;
      }
      this.deferrals.delete(slot.slotId);
    }
    return { expired, reconciled, withoutConversation, extraConversations, deferred, escalated };
  }

  /** NO_AUDIO deletion re-drive job (A1: separate from reconciliation). */
  async redriveDeletions(): Promise<number> {
    const day = this.deps.clock.now().toISOString().slice(0, 10);
    let redriven = 0;
    for (const conversationId of await this.deps.store.pendingVendorDeletions(
      this.config.redriveAfterSeconds,
    )) {
      await this.deps.workflow.enqueueVendorPurge({ kind: 'CONVERSATION', conversationId }, day);
      redriven += 1;
    }
    return redriven;
  }

  /** Both voice jobs, each isolated (kept for callers that sweep voice only). */
  async runOnce(): Promise<SweepReport & { readonly redriven: number }> {
    const report = await this.reconcile();
    return { ...report, redriven: await this.redriveDeletions() };
  }
}
