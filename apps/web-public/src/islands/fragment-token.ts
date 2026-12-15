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

/**
 * R3b N-5: the chrome's language links (`a[hreflang]`) would reload the view without the (already scrubbed) token, losing the action.
 * While a token is held, a click on one of them carries it as the next page's FRAGMENT (`/ru/unsubscribe/#u=<token>`), set on the link at
 * click time from this closure: it is never stored, never in a query, never sent to a server or in a Referer, and the next page scrubs it
 * on boot exactly as the mail link's. Only same-origin links are touched. Returns the detach function.
 * R3b c2 NIT-D: the token stays on the link only for the navigation it starts. The browser reads `href` in the click's activation step,
 * right after dispatch; the next task (and, at the latest, `pagehide`, before the page can enter the back/forward cache) puts the
 * original `href` back, so a page restored by Back holds no token in its DOM.
 */
export function carryTokenAcrossLanguageLinks(
  key: 'u' | 'm',
  token: () => string | null,
  doc: Pick<Document, 'addEventListener' | 'removeEventListener'> = document,
  origin: string = location.origin,
): () => void {
  const onClick = (event: Event): void => {
    const target = event.target instanceof Element ? event.target.closest('a[hreflang]') : null;
    const value = token();
    if (!(target instanceof HTMLAnchorElement) || value === null) return;
    const url = new URL(target.href, origin);
    if (url.origin !== origin) return;
    url.hash = new URLSearchParams({ [key]: value }).toString();
    const original = target.getAttribute('href');
    const restore = (): void => {
      clearTimeout(timer);
      removeEventListener('pagehide', restore);
      if (original === null) target.removeAttribute('href');
      else target.setAttribute('href', original);
    };
    target.href = url.href;
    const timer = setTimeout(restore, 0);
    addEventListener('pagehide', restore, { once: true });
  };
  doc.addEventListener('click', onClick, true);
  return () => doc.removeEventListener('click', onClick, true);
}
