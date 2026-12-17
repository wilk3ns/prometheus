/**
 * Configuration of the student app.
 *
 * RUNTIME (ADR-S-T8-04): origins, vendor identifiers and capability switches come from `/runtime-config.js`, which the edge renders per
 * deployment and index.html loads as its first blocking script. `runtimeConfig()` reads and validates it; main.tsx calls it before
 * anything renders and shows the offline card (the boot's transport-failure state) when the file is missing or invalid, so every other
 * caller runs only after a successful read. There are no defaults.
 *
 * BUILD TIME: only `VITE_VENDOR_ADAPTERS` (ADR-S-T7-12, A1 H-1): `prod` (Google Identity Services, Sign in with Apple JS, Cloudflare
 * Turnstile, Stripe, ElevenLabs) in every image; `local` (the stand-ins for core's mock-oidc and fakes) only in a dev-server or test build
 * the local edge serves. A literal in the bundle (vite.config.ts `define`), so the unused adapter set is dropped from it.
 */
import { readRuntimeConfig, type RuntimeConfig } from '@prometheus/runtime-config';
import { uploadOriginOf } from './upload-origin';

export const VENDOR_ADAPTERS: 'prod' | 'local' =
  import.meta.env.VITE_VENDOR_ADAPTERS === 'local' ? 'local' : 'prod';

/**
 * The deployment's public config (read and validated on every call: the global is frozen, and the check is a few comparisons). Throws
 * `RuntimeConfigError` when `/runtime-config.js` is missing or invalid.
 */
export const runtimeConfig = (): RuntimeConfig => readRuntimeConfig();

/** The read's failure, or `null` once the config is usable (main.tsx: the offline card instead of the app). */
export function runtimeConfigFailure(): unknown {
  try {
    runtimeConfig();
    return null;
  } catch (failure) {
    return failure;
  }
}

/** The apex origin: the landing and the legal pages. */
export const siteOrigin = (): string => runtimeConfig().origins.site;

/**
 * The parent pay origin (the 4-origin layout, ENG-T7 1.1 item 4): a parent link the server answers is shown, copied or shared only when it
 * is `{payOrigin}/p/#<token>` (R4c H-2).
 */
export const payOrigin = (): string => runtimeConfig().origins.pay;

/**
 * The only origin an upload PUT (and a presigned download link) may reach (R4c M-24): the configured object store, `https` unless the
 * build is the local-adapter one; `null` refuses every PUT as a transport failure.
 */
export const vaultUploadOrigin = (): string | null =>
  uploadOriginOf(runtimeConfig().origins.blob, VENDOR_ADAPTERS);

/** The support address of every legal page (comm 2026-12-13 §2). */
export const SUPPORT_EMAIL = 'support@prometheusedu.eu';
