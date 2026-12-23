/**
 * ADR-S-T7-12 browser vendor ports of the student app (OidcPort, CaptchaPort, VoiceClientPort). Each has a prod adapter (the real vendor SDK, loaded on demand from the origins
 * the app. production CSP allows) and a local adapter (a stand-in for core's local fakes, only in a `VITE_VENDOR_ADAPTERS=local` build
 * the local edge serves). The build picks one set (`load()` below); the other is not in the bundle.
 */
import type { VoiceRegion } from '@prometheus/contracts';
import type { UiLocale } from '@prometheus/ui-tokens/primitives';

export type OidcProviderName = 'GOOGLE' | 'APPLE';

/** Why a vendor step ended without a credential. `cancelled` is the person's own choice and shows nothing. */
export class VendorStepError extends Error {
  override readonly name = 'VendorStepError';
  constructor(readonly reason: 'cancelled' | 'unavailable') {
    super(reason);
  }
}

export interface OidcPort {
  /**
   * Runs the provider's sign-in for the server nonce (`POST /auth/nonce`) and resolves the provider's ID token, which the app posts to
   * `/auth/oauth/{google,apple}` and never keeps. Rejects with `VendorStepError`.
   *
   * R4a c3 M-11: the step renders into ITS OWN child of `host` (never `host` itself, which other steps share) and removes only that
   * child when it settles; `signal` aborts it: the timer is cleared, the widget removed, and it rejects `cancelled` at once.
   */
  idToken(
    provider: OidcProviderName,
    nonce: string,
    host: HTMLElement,
    locale: UiLocale,
    signal: AbortSignal,
  ): Promise<string>;
}

/**
 * What a bot-check token is for. The API accepts a token only for the action it was minted for (apps/core `auth-service.ts`,
 * `intake-service.ts`, `checkout-service.ts`), so every caller names its own.
 */
export type BotCheckAction = 'signin' | 'intake_session' | 'checkout';

export interface CaptchaPort {
  /**
   * A fresh single-use bot-check token (Turnstile) of `action` for one request. A visible challenge renders into its own child of `host`,
   * removed when the step settles (R4a c3 M-11); `signal` aborts the step (`cancelled`).
   */
  token(host: HTMLElement, locale: UiLocale, action: BotCheckAction, signal?: AbortSignal): Promise<string>;
}

export interface VendorAdapters {
  readonly oidc: OidcPort;
  readonly captcha: CaptchaPort;
  /** Loaded on first use (the vendor SDK is its own chunk). */
  readonly voice: () => Promise<VoiceClientPort>;
}

/** ADR-S-T7-12 VoiceClientPort: what a live voice conversation reports to the intake (vendor-neutral). */
export type VoiceEvent =
  | { readonly type: 'connected' }
  | { readonly type: 'mode'; readonly mode: 'speaking' | 'listening' }
  | { readonly type: 'message'; readonly source: 'ai' | 'user'; readonly text: string }
  /** the media connection was lost and is being re-established */
  | { readonly type: 'reconnecting' }
  | { readonly type: 'reconnected' }
  /** the conversation is over: the person ended it, the agent ended it (time limit, goodbye), or it failed */
  | { readonly type: 'ended'; readonly by: 'user' | 'agent' | 'error' };

export interface VoiceCall {
  setMuted(muted: boolean): void;
  /** Ends the conversation (idempotent); resolves once the vendor session is closed. */
  end(): Promise<void>;
}

export interface VoiceClientPort {
  /**
   * Connects to the conversation the server minted (`POST /intake/sessions` -> `conversation_token`). The client never holds an agent id
   * or an API key: the token is single-use and server-bound. Rejects with `VendorStepError('unavailable')` when no connection is possible.
   * `greeting` is what the server-configured agent opens with (COPY-U1 `intake.voice.opening_line`); only the local stand-in uses it.
   * `region` is the server's `voice_region` (ADR-S-T7-24): the adapter maps it to its own fixed hosts, never to a URL from the server.
   */
  start(
    conversationToken: string,
    onEvent: (event: VoiceEvent) => void,
    options: { readonly locale: UiLocale; readonly greeting: string; readonly region: VoiceRegion },
  ): Promise<VoiceCall>;
}
