/**
 * VoiceAgentPort (ENG-T3 §4.2/§4.4): ElevenLabs Agents Standard behind a port. Two agent profiles: `NO_AUDIO`
 * (zero audio retention, the default) and `QA_AUDIO_30D`. Vendor I/O is untrusted: callers validate everything.
 *
 * T3 review V1: nothing that bounds cost, duration or deletion travels through the client.
 *  - The duration cap is an AGENT-LEVEL vendor setting with client overrides disabled: one fixed agent per
 *    profile x call variant (T3 cycle-3 ruling: FREE 480 s, RETRY 435 s, BONUS 465 s), chosen server-side at mint
 *    and asserted by `verifyServerSidePolicy`.
 *  - Each minted token carries a server-side `correlationId` (our slot id) that the vendor reports back on the
 *    conversation in a SERVER-SET field only. A client-settable field (e.g. the SDK user id) is never read, so
 *    nothing the client sends can bind, unbind or re-attribute a call.
 */
export type VoiceAgentProfileName = 'NO_AUDIO' | 'QA_AUDIO_30D';

/** The call variant a token is minted for; each variant is a separate vendor agent with its own duration cap. */
export type VoiceCallVariant = 'FREE' | 'RETRY' | 'BONUS';

export interface MintRequest {
  readonly profile: VoiceAgentProfileName;
  /** Selects the fixed-duration vendor agent (the hard stop of the call); never influenced by the client. */
  readonly variant: VoiceCallVariant;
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
  /** The `correlationId` of the token the conversation was started with (vendor-reported, server-set field only). */
  readonly correlationId: string | undefined;
  /** Vendor-reported call duration (seconds), when the call has ended. */
  readonly durationSeconds: number | undefined;
  /**
   * T4 carry-in A3: the vendor reports the conversation as finished (`done` / `failed`). Unknown = NOT terminal, so
   * the sweeper defers a conversation that may still be running instead of settling a partial call.
   */
  readonly terminal: boolean;
}

/**
 * What the six fixed agents must satisfy before voice may start (T3 V1 + ENG-T4 §0.3 Item 4 + Q2): duration cap per
 * variant, client overrides off, NO_AUDIO never records / QA_AUDIO_30D records for 30 days, an allowlisted cheap
 * LLM with bounded output and burst off, and one identical template across all six clones.
 */
export interface VoiceAgentPolicy {
  readonly maxSecondsByVariant: Readonly<Record<VoiceCallVariant, number>>;
  readonly llmAllowlist: readonly string[];
  readonly maxLlmTokens: number;
}

export interface ConversationSummary {
  readonly conversationId: string;
  readonly correlationId: string | undefined;
}

export class VoiceVendorError extends Error {
  override readonly name = 'VoiceVendorError';
}

/** Which ElevenLabs residency the workspace lives in (ADR-S-T7-24): the browser picks its fixed LiveKit / API hosts from it. */
export type VoiceRegionName = 'GLOBAL' | 'EU';

export interface VoiceAgentPort {
  /** The residency of the workspace this adapter talks to, derived from its base URL. */
  readonly voiceRegion: VoiceRegionName;
  /** `econ.ai_usage_ledger.provider` / `family` for VOICE rows. */
  readonly ledgerProvider: string;
  readonly ledgerFamily: 'replay' | 'elevenlabs';
  /** Asserts `policy` on all six profile x variant agents. @throws VoiceVendorError */
  verifyServerSidePolicy(policy: VoiceAgentPolicy): Promise<void>;
  /** @throws VoiceVendorError when the vendor refuses or is unreachable. */
  mintConversationToken(request: MintRequest): Promise<MintedConversation>;
  /** @throws VoiceVendorError when the vendor is unreachable (a missing conversation is `found: false`). */
  getConversationFacts(conversationId: string): Promise<ConversationFacts>;
  /**
   * EVERY conversation of `profile`'s agents started inside the window (the adapter follows the vendor cursor to the
   * end of the window), with its server-set correlation. @throws VoiceVendorError (never a partial list)
   */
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
