import { DBOS } from '@dbos-inc/dbos-sdk';
import type { PostCallSteps } from '../app/post-call.js';
import type { PostCallSummary, PostCallWorkflowPort } from '../app/ports.js';

/**
 * Durable WF-11 `voice-post-call:${conversation_id}` on DBOS (`dbos_core`, app_core; ENG-T3 Q5). The deterministic
 * workflow id is the single-flight lock: a replayed / duplicate post-call webhook joins the existing run and can
 * never release, charge or meter twice. Steps are checkpointed; the vendor deletion step retries up to 3 times.
 * Must be registered before `launchCoreDurable`.
 */
export function postCallWorkflowId(conversationId: string): string {
  return `voice-post-call:${conversationId}`;
}

export function registerPostCallWorkflow(steps: PostCallSteps): PostCallWorkflowPort {
  const wf11 = DBOS.registerWorkflow(
    async (conversationId: string, sessionId: string, durationSeconds: number, endedReason: string) => {
      const released = await DBOS.runStep(() => steps.release(sessionId, durationSeconds, endedReason), {
        name: 'release-slot-and-quota',
      });
      const vendor = await DBOS.runStep(
        () => steps.verifyAndDelete(sessionId, conversationId, released.profile),
        {
          name: 'verify-no-audio-and-delete',
          retriesAllowed: true,
          maxAttempts: 3,
          intervalSeconds: 1,
          backoffRate: 2,
        },
      );
      const metered = await DBOS.runStep(
        () => steps.meter(sessionId, conversationId, durationSeconds, vendor.llmCostUsd),
        { name: 'meter-voice-cost' },
      );
      const summary: PostCallSummary = {
        workflowId: postCallWorkflowId(conversationId),
        applied: released.applied,
        vendorAudioPresent: vendor.audioPresent,
        vendorDeleted: vendor.deleted,
        callCostUsd: metered.callCostUsd,
        budgetBreached: metered.budgetBreached,
      };
      return summary;
    },
    { name: 'WF-11.VoicePostCall' },
  );

  return {
    async start(args) {
      const handle = await DBOS.startWorkflow(wf11, { workflowID: postCallWorkflowId(args.conversationId) })(
        args.conversationId,
        args.sessionId,
        args.durationSeconds,
        args.endedReason,
      );
      return handle.getResult();
    },
  };
}
