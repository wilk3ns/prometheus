import type { VoiceAgentPort } from '@prometheus/infra-ports';
import type { IntakeStore } from './ports.js';

/**
 * U-2 AccountCleanupHook (ENG-T3 §3.4): before the account cascade, delete every vendor conversation of the
 * applicant that was not already confirmed deleted (QA_AUDIO_30D recordings included), so no voice data outlives
 * the account. Structurally an identity `AccountCleanupHook` (`{ name, run }`), wired by the composition root.
 */
export function voiceCleanupHook(store: IntakeStore, voice: VoiceAgentPort) {
  return {
    name: 'intake.vendor-conversations',
    async run(applicantId: string): Promise<void> {
      for (const conversationId of await store.undeletedConversations(applicantId)) {
        await voice.deleteConversation(conversationId);
      }
    },
  };
}
