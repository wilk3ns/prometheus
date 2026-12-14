import { createApiClient, type ApiClient } from '@prometheus/api-client';
import { endSession, sessionState, touchSession } from './session';

/** The ceremony paths whose 401 is an answer about the CEREMONY (a refused assertion), not about a session that ended. */
const CEREMONY = /^\/api\/v1\/admin\/auth\/login\//;

function pathOf(input: RequestInfo | URL): string {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return new URL(url, 'https://ops.invalid').pathname;
}

/**
 * The `fetch` under the API client: it watches every ops-api answer. A 2xx restarts the idle mirror; a 401 outside the login ceremony
 * means the cookie's session is gone (idle, revoked, expired): the UI drops to the sign-in screen at once, whatever view asked.
 */
export function observingFetch(base: typeof fetch): typeof fetch {
  return async (input, init) => {
    const res = await base(input, init);
    const path = pathOf(input);
    if (res.status === 401 && !CEREMONY.test(path)) {
      if (sessionState.value === 'active') endSession('expired');
    } else if (res.ok) touchSession();
    return res;
  };
}

/**
 * ADR-S-T7-08/10: same-origin `/api/v1/admin/*` only, cookie transport (`credentials: 'same-origin'` in the client), no Authorization header,
 * no token in memory either: the ops session has no bearer at all. The browser adds the exact `Origin` to every non-GET itself.
 */
export function createOpsApi(base: typeof fetch = (input, init) => globalThis.fetch(input, init)): ApiClient {
  return createApiClient({ fetch: observingFetch(base) });
}

export const api: ApiClient = createOpsApi();
