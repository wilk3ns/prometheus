/**
 * Mailbox-link capabilities travel in the URL fragment (`#u=` unsubscribe, `#m=` reminder mute; apps/core msg/domain/mute-token.ts):
 * a fragment is never sent to a server, never logged by the edge and never part of a `Referer`, so a link scanner that fetches the URL
 * learns nothing. On boot the view reads it once and removes it from the address bar with `history.replaceState` (it then lives only in
 * this closure; it is not in history, a bookmark or a screenshot of the address bar).
 *
 * Shape: the server's stateless token, `base64url(claims).base64url(mac)`, at most 256 characters (both verifiers refuse longer). Anything
 * else is `invalid` without a request; a missing key is `missing`.
 */
export type FragmentToken =
  | { readonly kind: 'token'; readonly token: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' };

const TOKEN = /^[A-Za-z0-9_-]{1,200}\.[A-Za-z0-9_-]{1,100}$/;

export function takeFragmentToken(
  key: 'u' | 'm',
  loc: Pick<Location, 'hash' | 'pathname' | 'search'> = location,
  hist: Pick<History, 'replaceState' | 'state'> = history,
): FragmentToken {
  const hash = loc.hash.startsWith('#') ? loc.hash.slice(1) : loc.hash;
  if (hash !== '') hist.replaceState(hist.state, '', `${loc.pathname}${loc.search}`);
  const value = new URLSearchParams(hash).get(key);
  if (value === null || value === '') return { kind: 'missing' };
  return value.length <= 256 && TOKEN.test(value) ? { kind: 'token', token: value } : { kind: 'invalid' };
}
