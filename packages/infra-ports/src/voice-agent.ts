/**
 * VoiceAgentPort (ENG-T3 §4.2/§4.4): ElevenLabs Agents Standard behind a port. Two agent profiles: `NO_AUDIO`
 * (zero audio retention, the default) and `QA_AUDIO_30D`. Vendor I/O is untrusted: callers validate everything.
 */
export type VoiceAgentProfileName = 'NO_AUDIO' | 'QA_AUDIO_30D';

export interface MintRequest {
  readonly profile: VoiceAgentProfileName;
  readonly maxDurationSeconds: number;
  readonly dynamicVariables: Readonly<Record<string, string>>;
}

export interface MintedConversation {
  /** Short-lived WebRTC conversation token for the client SDK. */
  readonly conversationToken: string;
}

export interface ConversationFacts {
  readonly found: boolean;
  readonly hasAudio: boolean;
  /** LLM cost the vendor reports for the conversation (USD), when known. */
  readonly llmCostUsd: number | undefined;
}

export class VoiceVendorError extends Error {
  override readonly name = 'VoiceVendorError';
}

export interface VoiceAgentPort {
  /** `econ.ai_usage_ledger.provider` / `family` for VOICE rows. */
  readonly ledgerProvider: string;
  readonly ledgerFamily: 'replay' | 'elevenlabs';
  /** @throws VoiceVendorError when the vendor refuses or is unreachable. */
  mintConversationToken(request: MintRequest): Promise<MintedConversation>;
  getConversationFacts(conversationId: string): Promise<ConversationFacts>;
  /** Idempotent: deleting an already-deleted conversation succeeds. @throws VoiceVendorError */
  deleteConversation(conversationId: string): Promise<void>;
  /**
   * Verifies the post-call webhook HMAC over the RAW body (`ElevenLabs-Signature: t=<unix>,v0=<hex>`), with a
   * timestamp tolerance. Constant-time comparison.
   */
  verifyPostCallHmac(rawBody: string, signatureHeader: string | undefined, nowMs: number): boolean;
}
