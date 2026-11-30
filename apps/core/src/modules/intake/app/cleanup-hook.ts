import type { IntakeStore, PostCallWorkflowPort } from './ports.js';

/**
 * U-2 AccountCleanupHook (ENG-T3 §3.4; T3 review LOW-4 / HIGH-4): before the cascade, every vendor footprint of the
 * applicant that was not confirmed deleted (bound conversations, and slots whose conversation was never bound) is
 * handed to a DURABLE vendor purge on `dbos_core` with opaque ids only. The deletion of the account never waits on,
 * or fails because of, the vendor. Structurally an identity `AccountCleanupHook` (`{ name, run }`).
 */
export function voiceCleanupHook(store: IntakeStore, workflow: PostCallWorkflowPort) {
  return {
    name: 'intake.vendor-conversations',
    async run(applicantId: string): Promise<void> {
      for (const target of await store.vendorPurgeTargets(applicantId)) {
        await workflow.enqueueVendorPurge(target, 'u2');
      }
    },
  };
}
