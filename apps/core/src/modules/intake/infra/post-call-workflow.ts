import { DBOS } from '@dbos-inc/dbos-sdk';
import type { PostCallSteps, VendorAudioOutcome } from '../app/post-call.js';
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

export function postCallWorkflowId(conversationId: string): string {
  return `voice-post-call:${conversationId}`;
}

export function registerPostCallWorkflow(
  steps: PostCallSteps,
  policy: VendorRetryPolicy = DEFAULT_VENDOR_RETRY,
): PostCallWorkflowPort {
  const delays = retryDelays(policy);

  /** Runs `attempt` as checkpointed steps with durable sleeps in between; `null` once every attempt failed. */
  async function withLongRetry<T>(name: string, key: string, attempt: () => Promise<T>): Promise<T | null> {
    for (let i = 0; ; i += 1) {
      try {
        return await DBOS.runStep(attempt, { name: `${name}-${i}` });
      } catch {
        if (i >= delays.length) {
          await DBOS.runStep(() => Promise.resolve(steps.alertDeletionFailed(key, i + 1)), {
            name: `${name}-alert`,
          });
          return null;
        }
        await DBOS.sleep(delays[i] ?? policy.maxDelayMs);
      }
    }
  }

  const wf11 = DBOS.registerWorkflow(
    async (
      conversationId: string,
      slotId: string,
      durationSeconds: number,
      endedReason: string,
      mode: 'VERIFIED' | 'EXPIRED',
    ) => {
      const reconciled = await DBOS.runStep(
        () => steps.reconcile(slotId, durationSeconds, endedReason, mode),
        {
          name: 'reconcile-slot-and-quota',
        },
      );
      // HIGH-5: the spend is booked before any vendor call can fail
      const platform = await DBOS.runStep(() => steps.meterPlatform(slotId, durationSeconds), {
        name: 'meter-platform-cost',
      });
      const vendor: VendorAudioOutcome | null = await withLongRetry(
        'verify-no-audio-and-delete',
        conversationId,
        () => steps.verifyAndDelete(conversationId, reconciled.profile),
      );
      const metered =
        vendor === null
          ? platform
          : await DBOS.runStep(() => steps.meterLlm(slotId, vendor.llmCostUsd), { name: 'meter-llm-cost' });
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
    { name: 'WF-11.VoicePostCall' },
  );

  const purge = DBOS.registerWorkflow(
    async (target: VendorPurgeTarget) => {
      let conversationId: string | null = target.kind === 'CONVERSATION' ? target.conversationId : null;
      if (target.kind === 'SLOT_WINDOW') {
        const found = await withLongRetry('find-slot-conversation', target.slotId, () =>
          steps.findConversationForSlot({
            slotId: target.slotId,
            profile: target.profile,
            acquiredAt: target.acquiredAt,
            expiresAt: target.expiresAt,
          }),
        );
        conversationId = found ?? null;
      }
      if (conversationId === null) return { deleted: false, conversation: false };
      const id = conversationId;
      const done = await withLongRetry('purge-conversation', id, () => steps.deleteUnconditionally(id));
      return { deleted: done !== null, conversation: true };
    },
    { name: 'WF-11V.VoiceVendorPurge' },
  );

  return {
    async start(args) {
      const handle = await DBOS.startWorkflow(wf11, { workflowID: postCallWorkflowId(args.conversationId) })(
        args.conversationId,
        args.slotId,
        args.durationSeconds,
        args.endedReason,
        args.mode,
      );
      return { workflowId: handle.workflowID, result: handle.getResult() };
    },
    async enqueueVendorPurge(target, tag) {
      const key = target.kind === 'CONVERSATION' ? target.conversationId : target.slotId;
      await DBOS.startWorkflow(purge, { workflowID: `voice-vendor-purge:${key}:${tag}` })(target);
    },
  };
}
