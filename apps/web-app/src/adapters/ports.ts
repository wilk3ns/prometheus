/**
 * The build's adapter set (ADR-S-T7-12): a literal branch (vite.config.ts `define` fixes `VITE_VENDOR_ADAPTERS`), so the bundler drops
 * the set the build does not use; dependency-cruiser keeps adapters/prod from ever reaching adapters/local.
 *
 * Over it, the deployment's capability switches (ADR-S-T8-04 runtime config), whatever the build: a provider without a client id and a
 * switched-off voice are `unavailable` before any vendor code loads (the UI hides them already; this is the second line). With Turnstile
 * off (`turnstileSiteKey: null`, which the config accepts only in rehearsal, A1 H-1) no widget renders and the request carries
 * `REHEARSAL_BOT_TOKEN`: the API still requires a token, the rehearsal stack's bot policy accepts any, a live one verifies it at
 * Cloudflare and refuses it.
 */
import { runtimeConfig } from '../config';
import { VendorStepError, type VendorAdapters } from './types';

export const REHEARSAL_BOT_TOKEN = 'REHEARSAL-TURNSTILE-OFF';

let loading: Promise<VendorAdapters> | undefined;

function gated(set: VendorAdapters): VendorAdapters {
  const config = runtimeConfig();
  const unavailable = (): Promise<never> => Promise.reject(new VendorStepError('unavailable'));
  return {
    oidc: {
      idToken: (provider, nonce, host, locale, signal) =>
        (provider === 'GOOGLE' ? config.googleClientId : config.appleClientId) === null
          ? unavailable()
          : set.oidc.idToken(provider, nonce, host, locale, signal),
    },
    captcha:
      config.turnstileSiteKey === null ? { token: () => Promise.resolve(REHEARSAL_BOT_TOKEN) } : set.captcha,
    voice: config.voice ? set.voice : unavailable,
  };
}

export function vendorAdapters(): Promise<VendorAdapters> {
  loading ??= (
    import.meta.env.VITE_VENDOR_ADAPTERS === 'local'
      ? import('./local/vendors').then((m) => m.localVendors())
      : import('./prod/vendors').then((m) => m.prodVendors())
  ).then(gated);
  return loading;
}
