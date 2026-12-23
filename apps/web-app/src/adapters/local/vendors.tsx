import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import { render } from 'preact';
import { useState } from 'preact/hooks';
import { VendorStepError, type OidcProviderName, type VendorAdapters } from '../types';

/**
 * LOCAL STACK ONLY (ADR-S-T7-12): the stand-ins of a `VITE_VENDOR_ADAPTERS=local` build, which only the local 4-origin edge serves. Under
 * the local edge CSP no vendor origin is allowed, so neither Google Identity Services, Sign in with Apple nor Turnstile can load:
 *
 *  - OIDC: core's local composition verifies ID tokens from the `mock-oidc` service (deploy/compose/mock-oidc), which mints a token for a
 *    given nonce on its own loopback port. The page cannot reach that port (connect-src 'self'), so this stand-in shows the server nonce
 *    and takes the minted ID token back (the browser journey mints it from the test process, exactly as the core ITs do). It never
 *    invents a token: an empty field cannot continue, and core verifies whatever is pasted.
 *  - Captcha: Turnstile's documented always-pass TEST token, which only core's local Turnstile fake accepts (the prod verifier refuses it).
 *
 * The marker keeps the fitness gate `local-in-prod` able to see this module in a minified bundle (no production build may contain it).
 */
export const LOCAL_ADAPTER_MARKER = 'adapters/local/vendors';

/** Cloudflare's published always-pass test token (packages/infra-adapters local/turnstile-test.ts). */
const TURNSTILE_TEST_PASS_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';

const LABEL: Readonly<
  Record<
    UiLocale,
    { readonly title: string; readonly token: string; readonly go: string; readonly cancel: string }
  >
> = {
  en: {
    title: 'Local stack: mock-oidc',
    token: 'ID token minted for this nonce',
    go: 'Continue',
    cancel: 'Cancel',
  },
  az: {
    title: 'Lokal mühit: mock-oidc',
    token: 'Bu nonce üçün buraxılmış ID token',
    go: 'Davam et',
    cancel: 'Ləğv et',
  },
  ru: {
    title: 'Локальный стенд: mock-oidc',
    token: 'ID-токен, выпущенный для этого nonce',
    go: 'Продолжить',
    cancel: 'Отмена',
  },
};

function MockOidcForm(props: {
  readonly provider: OidcProviderName;
  readonly nonce: string;
  readonly locale: UiLocale;
  readonly done: (token: string | null) => void;
}) {
  const [token, setToken] = useState('');
  const text = LABEL[props.locale];
  return (
    <form
      class="pm-local-oidc"
      data-local-adapter={LOCAL_ADAPTER_MARKER}
      onSubmit={(event) => {
        event.preventDefault();
        if (token.trim() !== '') props.done(token.trim());
      }}
    >
      <p class="pm-field-label">
        {text.title} · {props.provider}
      </p>
      <code class="pm-local-nonce" data-mock-oidc-nonce={props.nonce}>
        {props.nonce}
      </code>
      <label class="pm-field-label" for="mockOidcToken">
        {text.token}
      </label>
      <textarea
        id="mockOidcToken"
        class="pm-input pm-local-token"
        rows={3}
        value={token}
        onInput={(event) => setToken(event.currentTarget.value)}
      />
      <div class="pm-utility-split">
        <button type="button" class="pm-text-btn" onClick={() => props.done(null)}>
          {text.cancel}
        </button>
        <button type="submit" class="pm-text-btn" disabled={token.trim() === ''}>
          {text.go}
        </button>
      </div>
    </form>
  );
}

export function localVendors(): VendorAdapters {
  return {
    oidc: {
      // R4a c3 M-11: the stand-in form lives in its own child of the shared host and leaves with its step (settled or aborted)
      idToken: (provider, nonce, host, locale, signal) =>
        new Promise<string>((resolve, reject) => {
          if (signal.aborted) {
            reject(new VendorStepError('cancelled'));
            return;
          }
          const own = document.createElement('div');
          host.append(own);
          const done = (token: string | null): void => {
            signal.removeEventListener('abort', abort);
            render(null, own);
            own.remove();
            if (token === null) reject(new VendorStepError('cancelled'));
            else resolve(token);
          };
          const abort = (): void => done(null);
          signal.addEventListener('abort', abort, { once: true });
          render(<MockOidcForm provider={provider} nonce={nonce} locale={locale} done={done} />, own);
        }),
    },
    captcha: {
      token: (_host, _locale, _action, signal) =>
        signal?.aborted === true
          ? Promise.reject(new VendorStepError('cancelled'))
          : Promise.resolve(TURNSTILE_TEST_PASS_TOKEN),
    },
    voice: () => import('./voice').then((m) => m.localVoice),
  };
}
