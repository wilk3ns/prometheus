import { CapabilityUnavailableError, VoiceVendorError, type VoiceAgentPort } from '@prometheus/infra-ports';
import { AGENT_VARIANT_SECONDS, VOICE_LLM_ALLOWLIST, VOICE_LLM_MAX_TOKENS } from '../domain/voice-rules.js';
import type { StructuredLog } from './voice-meter.js';
import type { VoiceAvailability } from './ports.js';

/**
 * Voice policy gate (V1 + T3 cycle-2 LOW-1 + ENG-T4 Q2 / Item 4). Voice may start only after the vendor confirmed,
 * for all six profile x variant agents: the fixed duration cap (480 / 435 / 465 s), client overrides disabled,
 * distinct ids, NO_AUDIO `record_voice === false` (QA_AUDIO_30D: true, 30 days), an allowlisted <= $0.15 LLM with
 * `max_tokens <= 250` and burst off, and one identical template hash (drift => 503). An unverifiable policy
 * fails closed on VOICE ONLY: the core still boots, voice start returns 503 VOICE_UNAVAILABLE, chat and auth stay
 * up, a P1 `VOICE_POLICY_UNVERIFIED` is raised. Every sweep re-verifies, so a vendor-side policy change disables voice
 * within one sweep and a restored policy re-enables it.
 *
 * Voice that is SWITCHED OFF (`VOICE=disabled`: the adapter answers every call with `CapabilityUnavailableError`) is not a failure of the vendor and raises no alert: there is nothing to verify, voice stays
 * unavailable, and nobody is paged at every boot and sweep (T8 P5c; the P1 is for an enabled vendor whose policy cannot be confirmed).
 */
export class VoicePolicyGate implements VoiceAvailability {
  private verified = false;

  constructor(
    private readonly voice: VoiceAgentPort,
    private readonly log: StructuredLog,
  ) {}

  isAvailable(): boolean {
    return this.verified;
  }

  /** Never throws: the outcome is the availability state. */
  async verify(): Promise<boolean> {
    try {
      await this.voice.verifyServerSidePolicy({
        maxSecondsByVariant: AGENT_VARIANT_SECONDS,
        llmAllowlist: VOICE_LLM_ALLOWLIST,
        maxLlmTokens: VOICE_LLM_MAX_TOKENS,
      });
      this.verified = true;
    } catch (error) {
      this.verified = false;
      if (error instanceof CapabilityUnavailableError) return false;
      this.log({
        event: 'VOICE_POLICY_UNVERIFIED',
        severity: 'P1',
        // vendor-error messages name the agent profile / variant and the cap only (no applicant data)
        reason: error instanceof VoiceVendorError ? error.message : 'unexpected error',
      });
    }
    return this.verified;
  }
}
