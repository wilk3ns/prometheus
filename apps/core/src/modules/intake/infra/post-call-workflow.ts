import { DBOS } from '@dbos-inc/dbos-sdk';
import { durableStep, durableWorkflow } from '../../../durable/dbos.js';
import {
  toUuid,
  toVendorConversationId,
  type AssertDurable,
  type DurableKey,
  type Uuid,
  type VendorConversationId,
} from '../../../durable/durable-types.js';
import { durableKey, vendorPurgeKey } from '../../../durable/keys.js';
import type { PostCallSteps, VendorAudioOutcome } from '../app/post-call.js';
import type { VoiceAgentProfile } from '@prometheus/contracts';
import type { PostCallSummary, PostCallWorkflowPort, VendorPurgeTarget } from '../app/ports.js';

/**
 * Durable voice workflows on DBOS (`dbos_core`, app_core; ENG-T3 Q5). Must be registered before `launchCoreDurable`.
 *  - WF-11 `voice-post-call:${conversation_id}`: the deterministic id is the single-flight lock (a replayed webhook
 *    joins the run). Order (HIGH-5): reconcile -> meter platform cost -> vendor deletion with LONG backoff (durable
 *    sleeps, each <= 1 h, ~24 h in total) -> meter LLM cost. A deletion that never succeeds raises the P1
 *    `VOICE_VENDOR_DELETE_FAILED` event; the reconciler sweeper re-drives it daily.
 *  - Vendor purge `voice-vendor-purge:${target}:${tag}` (U-2 and the sweeper): the same long backoff, never awaited
 *    by the caller, so account deletion never depends on vendor uptime (LOW-4).
 * Inputs and outputs are opaque ids and numbers only (HIGH-4).
 */
export interface VendorRetryPolicy {
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly totalBudgetMs: number;
}

/** Production policy: 1 s doubling, each wait capped at 1 h (ENG-01 §1), ~24 h of attempts in total. */
export const DEFAULT_VENDOR_RETRY: VendorRetryPolicy = {
  baseDelayMs: 1_000,
  maxDelayMs: 3_600_000,
  totalBudgetMs: 24 * 3_600_000,
};

/** The waits between attempts of a policy (attempts = waits + 1). */
export function retryDelays(policy: VendorRetryPolicy): number[] {
  const delays: number[] = [];
  let total = 0;
  for (let d = policy.baseDelayMs; total + Math.min(d, policy.maxDelayMs) <= policy.totalBudgetMs; d *= 2) {
    const wait = Math.min(d, policy.maxDelayMs);
    delays.push(wait);
    total += wait;
  }
  return delays;
}

export function postCallWorkflowId(conversationId: string): DurableKey {
  return durableKey('voice-post-call', toVendorConversationId(conversationId));
}

/** The vendor's call status as a closed set: the raw status is free text of a third party and never crosses the durable boundary. */
const ENDED_REASONS = ['done', 'failed', 'processing', 'initiated', 'in-progress', 'SWEPT_EXPIRED'] as const;
type EndedReason = (typeof ENDED_REASONS)[number] | 'OTHER';
const endedReasonOf = (raw: string): EndedReason => ENDED_REASONS.find((r) => r === raw) ?? 'OTHER';

/** A slot-window purge target with epoch-ms instants (an ISO string is not a Durable value). */
type DurablePurgeTarget =
  | { readonly kind: 'CONVERSATION'; readonly conversationId: VendorConversationId }
  | {
      readonly kind: 'SLOT_WINDOW';
      readonly slotId: Uuid;
      readonly profile: VoiceAgentProfile;
      readonly acquiredAtMs: number;
      readonly expiresAtMs: number;
    };

const durableTargetOf = (t: VendorPurgeTarget): DurablePurgeTarget =>
  t.kind === 'CONVERSATION'
    ? { kind: 'CONVERSATION', conversationId: toVendorConversationId(t.conversationId) }
    : {
        kind: 'SLOT_WINDOW',
        slotId: toUuid(t.slotId),
        profile: t.profile,
        acquiredAtMs: Date.parse(t.acquiredAt),
        expiresAtMs: Date.parse(t.expiresAt),
      };

export function registerPostCallWorkflow(
  steps: PostCallSteps,
  policy: VendorRetryPolicy = DEFAULT_VENDOR_RETRY,
): PostCallWorkflowPort {
  const delays = retryDelays(policy);

  /** Runs `attempt` as checkpointed steps with durable sleeps in between; `null` once every attempt failed. */
  async function withLongRetry<T>(
    name: string,
    key: string,
    attempt: () => Promise<T>,
    ...durable: AssertDurable<T>
  ): Promise<T | null> {
    for (let i = 0; ; i += 1) {
      try {
        return await durableStep(`${name}-${i}`, attempt, {}, ...durable);
      } catch {
        if (i >= delays.length) {
          await durableStep(`${name}-alert`, () => Promise.resolve(steps.alertDeletionFailed(key, i + 1)));
          return null;
        }
        await DBOS.sleep(delays[i] ?? policy.maxDelayMs);
      }
    }
  }

  const wf11 = durableWorkflow(
    'WF-11.VoicePostCall',
    async (
      conversationId: VendorConversationId,
      slotId: Uuid,
      durationSeconds: number,
      endedReason: EndedReason,
      mode: 'VERIFIED' | 'EXPIRED',
    ) => {
      const reconciled = await durableStep('reconcile-slot-and-quota', () =>
        steps.reconcile(slotId, durationSeconds, endedReason, mode),
      );
      // HIGH-5: the spend is booked before any vendor call can fail
      const platform = await durableStep('meter-platform-cost', () =>
        steps.meterPlatform(slotId, durationSeconds),
      );
      const vendor: VendorAudioOutcome | null = await withLongRetry(
        'verify-no-audio-and-delete',
        conversationId,
        () => steps.verifyAndDelete(conversationId, reconciled.profile),
      );
      const metered =
        vendor === null
          ? platform
          : await durableStep('meter-llm-cost', () => steps.meterLlm(slotId, vendor.llmCostUsd));
      const summary: PostCallSummary = {
        workflowId: postCallWorkflowId(conversationId),
        applied: reconciled.applied,
        vendorAudioPresent: vendor === null ? null : vendor.audioPresent,
        vendorDeleted: reconciled.profile === 'NO_AUDIO' ? vendor !== null : null,
        callCostUsd: metered.callCostUsd,
        budgetBreached: metered.budgetBreached,
      };
      return summary;
    },
  );

  const purge = durableWorkflow('WF-11V.VoiceVendorPurge', async (target: DurablePurgeTarget) => {
    let conversationId: VendorConversationId | null =
      target.kind === 'CONVERSATION' ? target.conversationId : null;
    if (target.kind === 'SLOT_WINDOW') {
      const found = await withLongRetry('find-slot-conversation', target.slotId, async () => {
        const id = await steps.findConversationForSlot({
          slotId: target.slotId,
          profile: target.profile,
          acquiredAt: new Date(target.acquiredAtMs).toISOString(),
          expiresAt: new Date(target.expiresAtMs).toISOString(),
        });
        return id === null ? null : toVendorConversationId(id);
      });
      conversationId = found ?? null;
    }
    if (conversationId === null) return { deleted: false, conversation: false };
    const id = conversationId;
    const done = await withLongRetry('purge-conversation', id, async () => {
      await steps.deleteUnconditionally(id);
      return true as const;
    });
    return { deleted: done !== null, conversation: true };
  });

  return {
    async start(args) {
      const conversationId = toVendorConversationId(args.conversationId);
      const handle = await DBOS.startWorkflow(wf11, { workflowID: postCallWorkflowId(conversationId) })(
        conversationId,
        toUuid(args.slotId),
        args.durationSeconds,
        endedReasonOf(args.endedReason),
        args.mode,
      );
      return { workflowId: handle.workflowID, result: handle.getResult() };
    },
    async enqueueVendorPurge(target, tag) {
      const durable = durableTargetOf(target);
      const key = durable.kind === 'CONVERSATION' ? durable.conversationId : durable.slotId;
      await DBOS.startWorkflow(purge, { workflowID: vendorPurgeKey(key, tag) })(durable);
    },
  };
}
