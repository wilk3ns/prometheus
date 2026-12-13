/**
 * ADR-S-T7-12 browser vendor ports of the student app. Each has a prod adapter (the real vendor SDK, loaded on demand from the origins
 * the app. production CSP allows) and a local adapter (a stand-in for core's local fakes, only in a `VITE_VENDOR_ADAPTERS=local` build
 * the local edge serves). The build picks one set (`load()` below); the other is not in the bundle.
 */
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
   */
  idToken(provider: OidcProviderName, nonce: string, host: HTMLElement, locale: UiLocale): Promise<string>;
}

export interface CaptchaPort {
  /** A fresh single-use bot-check token (Turnstile) for one sign-in request. `host` is where a visible challenge may render. */
  token(host: HTMLElement, locale: UiLocale): Promise<string>;
}

export interface VendorAdapters {
  readonly oidc: OidcPort;
  readonly captcha: CaptchaPort;
}
