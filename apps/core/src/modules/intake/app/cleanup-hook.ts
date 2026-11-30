import type { ClockPort } from '@prometheus/kernel';
import { chatBudgetKey } from './intake-service.js';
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

/**
 * U-2 AccountCleanupHook (ENG-T4 §0.3 Item 1; carry-in D1): BEFORE the cascade, today's chat sessions and spend
 * (own + already inherited) are written into the pseudonymous ANCHOR + EMAIL tombstones (180 days, no applicant id,
 * no raw PII), so deleting and re-registering on the same UTC day never resets the chat caps. The voice side of the
 * tombstone is written by the `trg_applicant_quota_tombstone` BEFORE DELETE trigger (migration 0005).
 */
export function chatTombstoneHook(
  store: IntakeStore,
  opaqueAnchorRef: (identityAnchorHmac: string) => string,
  clock: ClockPort,
) {
  return {
    name: 'intake.chat-tombstone',
    async run(applicantId: string): Promise<void> {
      const gate = await store.readGate(applicantId);
      if (gate === undefined) return;
      const key = chatBudgetKey(
        opaqueAnchorRef(gate.identityAnchorHmac),
        clock.now().toISOString().slice(0, 10),
      );
      await store.recordChatTombstone(applicantId, key);
    },
  };
}
