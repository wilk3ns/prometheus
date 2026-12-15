/**
 * Build-time configuration (Astro `PUBLIC_*` variables are inlined at build; nothing is read at runtime). The local 4-origin edge (M-D1)
 * builds with `PUBLIC_APP_ORIGIN=http://app.prometheusedu.localhost:7080`.
 */
const appOrigin = import.meta.env.PUBLIC_APP_ORIGIN ?? 'https://app.prometheusedu.eu';
if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(appOrigin))
  throw new Error(`PUBLIC_APP_ORIGIN must be a bare http(s) origin, got ${appOrigin}`);

/** The student app origin every CTA links into (ENG-T7 M-A item 1: "entry into app.prometheusedu.eu"). */
export const APP_ORIGIN: string = appOrigin;

/** The support address of the imprint and every legal page (comm 2026-12-13 §2, "Public Legal Pages" row). */
export const SUPPORT_EMAIL = 'support@prometheusedu.eu';
