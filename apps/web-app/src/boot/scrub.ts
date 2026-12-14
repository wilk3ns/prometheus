/**
 * ADR-S-T7-13 / ENG-T7 1.1 item 4: the FIRST module the entry evaluates (main.tsx imports it before anything else, and it imports
 * nothing). Capability material in the address bar is read once into this module's closure and removed with `history.replaceState`
 * before any other module runs, so no request, Referer, telemetry path, screenshot of the address bar or history entry carries it:
 *
 *  - the fragment, whole: `#token=` (the e-mail magic link, `/auth/magic#token=<43>`), `#t=` (the Telegram vault-upload deep link,
 *    redeemed in M-B4) and anything else a fragment may hold;
 *  - every query parameter except the two the landing's entry links carry (`lang`, `intake`): OIDC callback parameters (`code`,
 *    `state`, `id_token`), `token`, `magic_token`, `t` or any other.
 *
 * Only the two known fragment capabilities are kept (shape-checked); everything else is dropped unread.
 */

const KEPT_QUERY = new Set(['lang', 'intake']);
const MAGIC_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const VAULT_TOKEN = /^[A-Za-z0-9_-]{16,256}$/;

export interface Captured {
  /** `/auth/magic#token=` (EmailVerifyRequest `magic_token`). */
  magicToken: string | null;
  /** `#t=` (vault upload deep link, consumed by M-B4). */
  vaultToken: string | null;
}

/** Pure scrub of one URL: the cleaned path + query to put in the address bar, and the capabilities it held. */
export function scrubUrl(href: string): {
  readonly cleaned: string;
  readonly changed: boolean;
  readonly captured: Captured;
} {
  const url = new URL(href);
  const fragment = new URLSearchParams(url.hash.startsWith('#') ? url.hash.slice(1) : url.hash);
  const magic = fragment.get('token');
  const vault = fragment.get('t');
  const captured: Captured = {
    magicToken: magic !== null && MAGIC_TOKEN.test(magic) ? magic : null,
    vaultToken: vault !== null && VAULT_TOKEN.test(vault) ? vault : null,
  };
  const query = new URLSearchParams();
  for (const [key, value] of url.searchParams) if (KEPT_QUERY.has(key)) query.append(key, value);
  const search = query.toString();
  const cleaned = `${url.pathname}${search === '' ? '' : `?${search}`}`;
  return {
    cleaned,
    changed: url.hash !== '' || url.search !== (search === '' ? '' : `?${search}`),
    captured,
  };
}

const boot = scrubUrl(location.href);
if (boot.changed) history.replaceState(null, '', boot.cleaned);
const held: Captured = { ...boot.captured };

/** Hands a captured capability over once; later calls get `null` (it lives in exactly one place at a time). */
export function takeCaptured(key: keyof Captured): string | null {
  const value = held[key];
  held[key] = null;
  return value;
}

/**
 * R4c N-T: a sign-out drops a still-held upload link (the next person on this tab never redeems the previous one's). The magic-link token
 * is not dropped: its screen takes it before the "sign out and continue" it offers.
 */
export function dropCaptured(): void {
  held.vaultToken = null;
}

/** Whether a capability is still held (it is not handed over): the sign-in screen routes a held `#t=` back to its upload page. */
export function holdsCaptured(key: keyof Captured): boolean {
  return held[key] !== null;
}
