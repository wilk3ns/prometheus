import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import { runtimeConfig } from '../../config';
import { VendorStepError, type BotCheckAction, type OidcProviderName, type VendorAdapters } from '../types';

/**
 * PRODUCTION vendor adapters (ADR-S-T7-12): each SDK is loaded on first use, as an external script from exactly the origin the app. prod
 * CSP lists (deploy/edge/matrix.mjs `VENDOR.app`), never inlined, never before the person asks to sign in. The ID token and the Turnstile
 * token only pass through to the API body; nothing is stored. The client ids and the site key are the runtime config's (ADR-S-T8-04); a
 * provider whose id is `null` is off and never loads. [ASSUMPTION, not runnable in T7: needs the real client ids / site key and a TLS
 * origin the vendors accept; the local build uses adapters/local instead.]
 *
 * R4a M-3: Google runs the user-gesture button flow (`renderButton` into the card's vendor host), never One Tap `prompt()` (its
 * exponential cool-down after one dismissal made the button silently do nothing). Every vendor step is bounded by VENDOR_STEP_MS and
 * settles as `unavailable` when it neither answers nor fails, so the card never spins forever; Turnstile's expiry and timeout callbacks
 * settle it too.
 *
 * T8 PROD-ADAPTER CHECKLIST (execute on the real origin before the live gate):
 *  1. Google: the rendered button appears in the card, the ID token carries the server nonce, FedCM on Chrome; while the step runs only
 *     the Google button is busy, the e-mail form stays usable, and the card's Cancel ABORTS the step at once (R4a c3 M-11: its timer is
 *     cleared, its own button node removed, no `POST /auth/oauth/*` follows; a new Google attempt within 120 s gets a fresh button, and a
 *     Turnstile widget rendered meanwhile for the e-mail form survives the cancel); a closed popup that never answers times out to
 *     `unavailable` after VENDOR_STEP_MS.
 *  2. Apple: popup sign-in on Safari/iOS, cancel -> `cancelled`, the nonce round-trip.
 *  3. Turnstile: interaction-only challenge, `expired-callback` and `timeout-callback` reached, a fresh token per sign-in request.
 *  4. The CSP of app. (deploy/edge/matrix.mjs) allows exactly these SDK origins; no console CSP violation.
 */

const SDK = {
  google: 'https://accounts.google.com/gsi/client',
  apple: 'https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js',
  turnstile: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
} as const;

/** The longest a vendor step may stay unanswered before it settles as `unavailable` (R4a M-3). */
export const VENDOR_STEP_MS = 120_000;

/**
 * Bounds a vendor step (R4a M-3) and makes it abortable (R4a c3 M-11): it settles `unavailable` after VENDOR_STEP_MS, `cancelled` the
 * moment `signal` aborts, and in every case clears its own timer and runs its own cleanup exactly once (removing only its own node).
 */
export function bounded<T>(work: Promise<T>, cleanup: () => void, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new VendorStepError('unavailable')), VENDOR_STEP_MS);
    onAbort = () => reject(new VendorStepError('cancelled'));
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([work, stop]).finally(() => {
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    cleanup();
  });
}

/** The step's own container inside the shared vendor host (R4a c3 M-11: a step never clears another step's widget). */
function ownNode(host: HTMLElement): HTMLElement {
  const node = document.createElement('div');
  host.append(node);
  return node;
}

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
        use_fedcm_for_button: boolean;
      }): void;
      renderButton(
        parent: HTMLElement,
        options: { type: 'standard'; theme: 'outline'; size: 'large'; text: 'continue_with'; locale: string },
      ): void;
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
      action: BotCheckAction;
      language: string;
      appearance: 'interaction-only';
      callback: (token: string) => void;
      'error-callback': () => void;
      'expired-callback': () => void;
      'timeout-callback': () => void;
    },
  ): string;
  remove(widget: string): void;
}

const vendorGlobal = <T>(name: string): T => {
  const value = (globalThis as Record<string, unknown>)[name];
  if (value === undefined) throw new VendorStepError('unavailable');
  return value as T;
};

async function googleIdToken(
  nonce: string,
  host: HTMLElement,
  locale: UiLocale,
  signal: AbortSignal,
): Promise<string> {
  const clientId = runtimeConfig().googleClientId;
  if (clientId === null) throw new VendorStepError('unavailable');
  await loadScript(SDK.google);
  if (signal.aborted) throw new VendorStepError('cancelled');
  const own = ownNode(host);
  const google = vendorGlobal<GoogleIdentity>('google');
  const answer = new Promise<string>((resolve, reject) => {
    google.accounts.id.initialize({
      client_id: clientId,
      nonce,
      use_fedcm_for_button: true,
      callback: (response) =>
        response.credential === undefined
          ? reject(new VendorStepError('cancelled'))
          : resolve(response.credential),
    });
    // the person's own click on Google's button starts the flow (a user gesture; no One Tap cool-down)
    google.accounts.id.renderButton(own, {
      type: 'standard',
      theme: 'outline',
      size: 'large',
      text: 'continue_with',
      locale,
    });
  });
  return bounded(answer, () => own.remove(), signal);
}

async function appleIdToken(nonce: string, signal: AbortSignal): Promise<string> {
  const clientId = runtimeConfig().appleClientId;
  if (clientId === null) throw new VendorStepError('unavailable');
  await loadScript(SDK.apple);
  if (signal.aborted) throw new VendorStepError('cancelled');
  const apple = vendorGlobal<AppleIdentity>('AppleID');
  apple.auth.init({
    clientId,
    scope: 'email',
    redirectURI: `${location.origin}/sign-in`,
    usePopup: true,
    nonce,
  });
  try {
    const answer = await bounded(apple.auth.signIn(), () => undefined, signal);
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
      idToken: (
        provider: OidcProviderName,
        nonce: string,
        host: HTMLElement,
        locale: UiLocale,
        signal: AbortSignal,
      ) => (provider === 'GOOGLE' ? googleIdToken(nonce, host, locale, signal) : appleIdToken(nonce, signal)),
    },
    captcha: {
      async token(host: HTMLElement, locale: UiLocale, action: BotCheckAction, signal?: AbortSignal) {
        const sitekey = runtimeConfig().turnstileSiteKey;
        if (sitekey === null) throw new VendorStepError('unavailable');
        await loadScript(SDK.turnstile);
        if (signal?.aborted === true) throw new VendorStepError('cancelled');
        const turnstile = vendorGlobal<Turnstile>('turnstile');
        const own = ownNode(host);
        let widget: string | undefined;
        const answer = new Promise<string>((resolve, reject) => {
          const fail = (): void => reject(new VendorStepError('unavailable'));
          widget = turnstile.render(own, {
            sitekey,
            action,
            language: locale,
            appearance: 'interaction-only',
            callback: resolve,
            'error-callback': fail,
            'expired-callback': fail,
            'timeout-callback': fail,
          });
        });
        return bounded(
          answer,
          () => {
            if (widget !== undefined) turnstile.remove(widget);
            own.remove();
          },
          signal,
        );
      },
    },
    // ADR-S-T7-24 (fallback, builder e8e6b52 + cd29a0a): the web-surfaces gate exempts, in the voice chunk only and once each, livekit's
    // inlined loglevel persist/read/clear, its cookieStore existence check and the SDK's pinned libsamplerate URL (never fetched on the
    // WebRTC path). No code here calls setLogLevel; the runtime guard (tests/e2e-web/specs/probes/voice-storage.spec.ts) proves the
    // origin's storage and cookies stay unchanged with the real adapter loaded, with a failing control.
    voice: () => import('./voice').then((m) => m.prodVoice),
  };
}
