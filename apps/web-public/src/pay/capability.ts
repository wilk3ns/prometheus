/**
 * The parent's pay-link capability (ADR-S-T7-13, ENG-T4 §4.2). The link core mints is `{pay origin}/p/#<token>`: the token sits in the
 * fragment, which a browser never sends to a server, never logs at the edge and never puts in a `Referer`. The older `/p/<token>` path
 * form (ux/01 §2) is accepted too; the edge rewrites `/p/*` to this static shell, so that form never reaches an upstream either.
 *
 * `takePayCapability` runs as the FIRST statement of the page's entry module, before any other module is evaluated (this file imports
 * nothing and has no side effect of its own): it reads the token once and replaces the address bar with the bare `/p/` at once, so the
 * token is not in history, a bookmark, a screenshot of the address bar or any URL a later script could read. From then on it lives only
 * in the closure the entry hands to the app; it leaves the page only inside same-origin POST bodies.
 *
 * Stripe's return from a redirect-based authentication (`?redirect_status=...`, only if a bank forces a full-page 3DS redirect) arrives
 * on `/p/` without the token; its outcome is read and scrubbed the same way (the client secret it carries is never kept).
 */
export type PayCapability =
  | { readonly kind: 'token'; readonly token: string }
  | { readonly kind: 'returned'; readonly status: 'succeeded' | 'processing' | 'failed' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' };

/** contracts `PayToken`: 256-bit capability, 43 base64url characters. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The address bar after the scrub: the shell's own path, nothing else. */
export const SCRUBBED_PATH = '/p/';

export function takePayCapability(
  loc: Pick<Location, 'hash' | 'pathname' | 'search'> = location,
  hist: Pick<History, 'replaceState' | 'state'> = history,
): PayCapability {
  const fromHash = loc.hash.startsWith('#') ? loc.hash.slice(1) : loc.hash;
  const segments = loc.pathname.split('/');
  // `/p/<token>`: segments ['', 'p', '<token>', ...]
  const fromPath = segments[1] === 'p' ? (segments[2] ?? '') : '';
  const query = new URLSearchParams(loc.search);
  const redirectStatus = query.get('redirect_status');

  if (fromHash !== '' || fromPath !== '' || loc.search !== '') hist.replaceState(null, '', SCRUBBED_PATH);

  const raw = fromHash !== '' ? fromHash : decodeSegment(fromPath);
  if (raw !== '') return TOKEN.test(raw) ? { kind: 'token', token: raw } : { kind: 'invalid' };
  if (redirectStatus === 'succeeded' || redirectStatus === 'processing')
    return { kind: 'returned', status: redirectStatus };
  if (redirectStatus !== null) return { kind: 'returned', status: 'failed' };
  return { kind: 'missing' };
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
