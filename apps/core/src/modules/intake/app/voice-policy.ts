import { VoiceVendorError, type VoiceAgentPort } from '@prometheus/infra-ports';
import { AGENT_VARIANT_SECONDS } from '../domain/voice-rules.js';
import type { StructuredLog } from './voice-meter.js';
import type { VoiceAvailability } from './ports.js';

/**
 * Voice policy gate (V1 + T3 cycle-2 LOW-1). Voice may start only after the vendor confirmed, for every profile x
 * variant agent, the fixed duration cap (480 / 435 / 465 s) with client overrides disabled. An unverifiable policy
 * fails closed on VOICE ONLY: the core still boots, voice start returns 503 VOICE_UNAVAILABLE, chat and auth stay
 * up, a P1 `VOICE_POLICY_UNVERIFIED` is raised. Every sweep re-verifies, so a vendor-side policy change disables voice
 * within one sweep and a restored policy re-enables it.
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
      await this.voice.verifyServerSidePolicy(AGENT_VARIANT_SECONDS);
      this.verified = true;
    } catch (error) {
      this.verified = false;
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
