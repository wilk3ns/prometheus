/**
 * VoiceAgentPort (ENG-T3 §4.2/§4.4): ElevenLabs Agents Standard behind a port. Two agent profiles: `NO_AUDIO`
 * (zero audio retention, the default) and `QA_AUDIO_30D`. Vendor I/O is untrusted: callers validate everything.
 *
 * T3 review V1: nothing that bounds cost, duration or deletion travels through the client.
 *  - The duration cap is an AGENT-LEVEL vendor setting with client overrides disabled
 *    (`verifyServerSidePolicy` asserts it at boot).
 *  - Each minted token carries a server-side `correlationId` (our slot id) that the vendor reports back on the
 *    conversation, so webhooks are bound by asking the vendor, never by a value the client may omit or forge.
 */
export type VoiceAgentProfileName = 'NO_AUDIO' | 'QA_AUDIO_30D';

export interface MintRequest {
  readonly profile: VoiceAgentProfileName;
  /** The server-side cap of this call (reservation basis); the agent-level vendor limit is the hard stop. */
  readonly maxDurationSeconds: number;
  /** Opaque server id (the voice slot id) the vendor attaches to the conversation it creates for this token. */
  readonly correlationId: string;
  /** Agent personalisation (first name, language, ...), sent server-side; NEVER returned to the client. */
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
  /** The `correlationId` of the token the conversation was started with (vendor-reported). */
  readonly correlationId: string | undefined;
  /** Vendor-reported call duration (seconds), when the call has ended. */
  readonly durationSeconds: number | undefined;
}

export interface ConversationSummary {
  readonly conversationId: string;
  readonly correlationId: string | undefined;
}

export class VoiceVendorError extends Error {
  override readonly name = 'VoiceVendorError';
}

export interface VoiceAgentPort {
  /** `econ.ai_usage_ledger.provider` / `family` for VOICE rows. */
  readonly ledgerProvider: string;
  readonly ledgerFamily: 'replay' | 'elevenlabs';
  /** Asserts the agent-level duration cap (<= 480 s) and disabled client overrides. @throws VoiceVendorError */
  verifyServerSidePolicy(): Promise<void>;
  /** @throws VoiceVendorError when the vendor refuses or is unreachable. */
  mintConversationToken(request: MintRequest): Promise<MintedConversation>;
  /** @throws VoiceVendorError when the vendor is unreachable (a missing conversation is `found: false`). */
  getConversationFacts(conversationId: string): Promise<ConversationFacts>;
  /** Conversations of `profile`'s agent started inside the window (sweeper reconciliation). */
  listConversations(query: {
    readonly profile: VoiceAgentProfileName;
    readonly startedAfter: Date;
    readonly startedBefore: Date;
  }): Promise<ConversationSummary[]>;
  /** Idempotent: deleting an already-deleted conversation succeeds. @throws VoiceVendorError */
  deleteConversation(conversationId: string): Promise<void>;
  /**
   * Verifies the post-call webhook HMAC over the RAW body (`ElevenLabs-Signature: t=<unix>,v0=<hex>`), with a
   * timestamp tolerance. Constant-time comparison.
   */
  verifyPostCallHmac(rawBody: string, signatureHeader: string | undefined, nowMs: number): boolean;
}
