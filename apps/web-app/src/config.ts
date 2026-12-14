/**
 * Build-time configuration (Vite `VITE_*` variables are inlined at build; nothing is read at runtime, nothing is secret).
 *
 *  - `VITE_PUBLIC_SITE_ORIGIN`: the apex (landing, legal pages) the portal links back to. The local 4-origin edge builds with
 *    `http://prometheusedu.localhost:7080`.
 *  - `VITE_VENDOR_ADAPTERS` (ADR-S-T7-12): `prod` (Google Identity Services, Sign in with Apple JS, Cloudflare Turnstile) in every
 *    deployable build; `local` (the stand-ins for core's mock-oidc and Turnstile test fake) only in a build the local edge serves. The
 *    value is a literal in the bundle (vite.config.ts `define`), so the unused adapters are dropped from it.
 *  - `VITE_VAULT_UPLOAD_ORIGIN` (R4c M-24): the one origin a document PUT may go to (the presigned object store; the same origin as the
 *    app. CSP `connect-src` blob entry). `https` in every deployable build; the local-adapter build defaults to the local MinIO.
 *  - `VITE_GOOGLE_CLIENT_ID`, `VITE_APPLE_CLIENT_ID`, `VITE_TURNSTILE_SITE_KEY`: public identifiers of the prod adapters.
 */
const siteOrigin = import.meta.env.VITE_PUBLIC_SITE_ORIGIN ?? 'https://prometheusedu.eu';
if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(siteOrigin))
  throw new Error(`VITE_PUBLIC_SITE_ORIGIN must be a bare http(s) origin, got ${siteOrigin}`);

/** The apex origin: the landing and the legal pages. */
export const SITE_ORIGIN: string = siteOrigin;

/**
 * The parent pay origin, `pay.` under the apex (the 4-origin layout, ENG-T7 1.1 item 4): a parent link the server answers is shown, copied
 * or shared only when it is `{PAY_ORIGIN}/p/#<token>` (R4c H-2).
 */
export const PAY_ORIGIN: string = ((apex: URL) => `${apex.protocol}//pay.${apex.host}`)(new URL(siteOrigin));

export const VENDOR_ADAPTERS: 'prod' | 'local' =
  import.meta.env.VITE_VENDOR_ADAPTERS === 'local' ? 'local' : 'prod';

/** R4c M-24: a bare origin, `https` unless the build is the local-adapter one; anything else (or nothing) is `null` and refuses every PUT. */
export function uploadOriginOf(value: string | undefined, adapters: 'prod' | 'local'): string | null {
  const raw = value ?? (adapters === 'local' ? 'http://localhost:9000' : undefined);
  if (raw === undefined || !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(raw)) return null;
  if (!raw.startsWith('https://') && adapters !== 'local') return null;
  return raw;
}

/** The only origin an upload PUT may reach (`null`: none; uploads then fail closed as a transport refusal). */
export const VAULT_UPLOAD_ORIGIN: string | null = uploadOriginOf(
  import.meta.env.VITE_VAULT_UPLOAD_ORIGIN,
  VENDOR_ADAPTERS,
);

export const GOOGLE_CLIENT_ID: string = import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '';
export const APPLE_CLIENT_ID: string = import.meta.env.VITE_APPLE_CLIENT_ID ?? '';
export const TURNSTILE_SITE_KEY: string = import.meta.env.VITE_TURNSTILE_SITE_KEY ?? '';

/** The support address of every legal page (comm 2026-12-13 §2). */
export const SUPPORT_EMAIL = 'support@prometheusedu.eu';
