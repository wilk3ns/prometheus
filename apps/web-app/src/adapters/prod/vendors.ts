import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import { APPLE_CLIENT_ID, GOOGLE_CLIENT_ID, TURNSTILE_SITE_KEY } from '../../config';
import { VendorStepError, type OidcProviderName, type VendorAdapters } from '../types';

/**
 * PRODUCTION vendor adapters (ADR-S-T7-12): each SDK is loaded on first use, as an external script from exactly the origin the app. prod
 * CSP lists (deploy/edge/matrix.mjs `VENDOR.app`), never inlined, never before the person asks to sign in. The ID token and the Turnstile
 * token only pass through to the API body; nothing is stored. [ASSUMPTION, not runnable in T7: needs the real client ids / site key
 * and a TLS origin the vendors accept; the local build uses adapters/local instead.]
 */

const SDK = {
  google: 'https://accounts.google.com/gsi/client',
  apple: 'https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js',
  turnstile: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
} as const;

const scripts = new Map<string, Promise<void>>();

function loadScript(src: string): Promise<void> {
  let pending = scripts.get(src);
  if (pending === undefined) {
    pending = new Promise<void>((resolve, reject) => {
      const element = document.createElement('script');
      element.src = src;
      element.async = true;
      element.referrerPolicy = 'no-referrer';
      element.addEventListener('load', () => resolve(), { once: true });
      element.addEventListener('error', () => reject(new VendorStepError('unavailable')), { once: true });
      document.head.append(element);
    });
    // a failed load may be retried on the next attempt
    pending.catch(() => scripts.delete(src));
    scripts.set(src, pending);
  }
  return pending;
}

interface GoogleIdentity {
  accounts: {
    id: {
      initialize(config: {
        client_id: string;
        nonce: string;
        callback: (response: { credential?: string }) => void;
        use_fedcm_for_prompt: boolean;
        cancel_on_tap_outside: boolean;
      }): void;
      prompt(listener?: (moment: { isNotDisplayed(): boolean; isSkippedMoment(): boolean }) => void): void;
    };
  };
}

interface AppleIdentity {
  auth: {
    init(config: {
      clientId: string;
      scope: string;
      redirectURI: string;
      usePopup: boolean;
      nonce: string;
    }): void;
    signIn(): Promise<{ authorization?: { id_token?: string } }>;
  };
}

interface Turnstile {
  render(
    host: HTMLElement,
    options: {
      sitekey: string;
      language: string;
      appearance: 'interaction-only';
      callback: (token: string) => void;
      'error-callback': () => void;
    },
  ): string;
  remove(widget: string): void;
}

const vendorGlobal = <T>(name: string): T => {
  const value = (globalThis as Record<string, unknown>)[name];
  if (value === undefined) throw new VendorStepError('unavailable');
  return value as T;
};

async function googleIdToken(nonce: string): Promise<string> {
  if (GOOGLE_CLIENT_ID === '') throw new VendorStepError('unavailable');
  await loadScript(SDK.google);
  const google = vendorGlobal<GoogleIdentity>('google');
  return new Promise<string>((resolve, reject) => {
    google.accounts.id.initialize({
      client_id: GOOGLE_CLIENT_ID,
      nonce,
      use_fedcm_for_prompt: true,
      cancel_on_tap_outside: true,
      callback: (response) =>
        response.credential === undefined
          ? reject(new VendorStepError('cancelled'))
          : resolve(response.credential),
    });
    google.accounts.id.prompt((moment) => {
      if (moment.isNotDisplayed()) reject(new VendorStepError('unavailable'));
      else if (moment.isSkippedMoment()) reject(new VendorStepError('cancelled'));
    });
  });
}

async function appleIdToken(nonce: string): Promise<string> {
  if (APPLE_CLIENT_ID === '') throw new VendorStepError('unavailable');
  await loadScript(SDK.apple);
  const apple = vendorGlobal<AppleIdentity>('AppleID');
  apple.auth.init({
    clientId: APPLE_CLIENT_ID,
    scope: 'email',
    redirectURI: `${location.origin}/sign-in`,
    usePopup: true,
    nonce,
  });
  try {
    const answer = await apple.auth.signIn();
    const token = answer.authorization?.id_token;
    if (token === undefined) throw new VendorStepError('cancelled');
    return token;
  } catch (error) {
    throw error instanceof VendorStepError ? error : new VendorStepError('cancelled');
  }
}

export function prodVendors(): VendorAdapters {
  return {
    oidc: {
      idToken: (provider: OidcProviderName, nonce: string) =>
        provider === 'GOOGLE' ? googleIdToken(nonce) : appleIdToken(nonce),
    },
    captcha: {
      async token(host: HTMLElement, locale: UiLocale) {
        if (TURNSTILE_SITE_KEY === '') throw new VendorStepError('unavailable');
        await loadScript(SDK.turnstile);
        const turnstile = vendorGlobal<Turnstile>('turnstile');
        return new Promise<string>((resolve, reject) => {
          const widget = turnstile.render(host, {
            sitekey: TURNSTILE_SITE_KEY,
            language: locale,
            appearance: 'interaction-only',
            callback: (token) => {
              turnstile.remove(widget);
              resolve(token);
            },
            'error-callback': () => {
              turnstile.remove(widget);
              reject(new VendorStepError('unavailable'));
            },
          });
        });
      },
    },
  };
}
