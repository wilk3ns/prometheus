import { cacheControlOf, NotFound, retryAfterOf, WikiUnavailable, type CacheHint } from './api';

/**
 * The outcome of one wiki page's data load, and the response status + headers it sets (T7 M-A2).
 *
 *  - `ok`: 200, `Cache-Control` from the upstream responses the page used (`CacheHint`).
 *  - `notFound`: ONE 404 for every reason (unknown slug, malformed slug, a node that is not ACTIVE or is QUARANTINED: the API answers
 *    all of them with the same 404, and a malformed slug never reaches it). Same body, same headers: the response never tells a
 *    quarantined node from a missing one.
 *  - `unavailable`: 503 + `Retry-After`, `no-store` (the upstream failed or answered a shape the page cannot render; on core's
 *    per-address 429 the `Retry-After` is the upstream's).
 */
export type Loaded<T> =
  | { readonly kind: 'ok'; readonly data: T; readonly hint: CacheHint }
  | { readonly kind: 'notFound' }
  | { readonly kind: 'unavailable'; readonly retryAfterSeconds: number };

export const NOT_FOUND_CACHE_CONTROL = 'public, max-age=60';

export async function load<T>(fetchPage: () => Promise<readonly [T, CacheHint]>): Promise<Loaded<T>> {
  try {
    const [data, hint] = await fetchPage();
    return { kind: 'ok', data, hint };
  } catch (error) {
    if (error instanceof NotFound) return { kind: 'notFound' };
    if (error instanceof WikiUnavailable) {
      // one operational line: the API path (a slug that passed the segment rule) and the failure, never headers or client data
      console.error(`[wiki] upstream unavailable: ${error.message}`);
      return { kind: 'unavailable', retryAfterSeconds: retryAfterOf(error) };
    }
    throw error;
  }
}

export interface MutableResponse {
  status?: number | undefined;
  readonly headers: Headers;
}

export function respond(response: MutableResponse, loaded: Loaded<unknown>): void {
  if (loaded.kind === 'ok') {
    response.status = 200;
    response.headers.set('Cache-Control', cacheControlOf(loaded.hint));
  } else if (loaded.kind === 'notFound') {
    response.status = 404;
    response.headers.set('Cache-Control', NOT_FOUND_CACHE_CONTROL);
  } else {
    response.status = 503;
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Retry-After', String(loaded.retryAfterSeconds));
  }
}
