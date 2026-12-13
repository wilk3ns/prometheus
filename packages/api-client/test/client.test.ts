import { describe, expect, it, vi } from 'vitest';
import {
  ApiProblemError,
  ApiTransportError,
  apiPath,
  assertApiPath,
  createAccessTokenHolder,
  createApiClient,
  failureView,
  priceChangeOf,
  type ApiPath,
} from '../src/index.js';

// the page origin of the test environment (happy-dom): an `origin` override that differs from it is refused (NIT-4)
const ORIGIN = globalThis.location.origin;

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': status >= 400 ? 'application/problem+json' : 'application/json',
      ...headers,
    },
  });

type FetchCall = [input: RequestInfo | URL, init: RequestInit | undefined];

function fakeFetch(...answers: (Response | Error | ((init: RequestInit) => Promise<Response>))[]) {
  const calls: FetchCall[] = [];
  const impl = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push([input, init]);
    const next = answers.shift();
    if (next === undefined) throw new Error('unexpected request');
    if (next instanceof Error) return Promise.reject(next);
    if (typeof next === 'function') return next(init ?? {});
    return Promise.resolve(next);
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

const headerOf = (call: FetchCall | undefined, name: string): string | undefined =>
  (call?.[1]?.headers as Record<string, string> | undefined)?.[name];

describe('same-origin only (ADR-S-T7-10)', () => {
  it.each([
    'https://evil.example/api/v1/me',
    '//evil.example/api/v1/me',
    '/api/v2/me',
    '/api/v1/../admin',
    '/api/v1/a//b',
    '/api/v1/me\\x',
    'api/v1/me',
  ])('refuses %s before any request leaves', async (path) => {
    const { impl, calls } = fakeFetch();
    const client = createApiClient({ origin: ORIGIN, fetch: impl });
    expect(() => assertApiPath(path)).toThrow(TypeError);
    await expect(client.get(path as ApiPath)).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  // HIGH-2 (R2 cycle 1): WHATWG URL treats `%2e` as `.` in a dot segment, so these resolved to other endpoints before the fix
  const TRAVERSALS = [
    '/api/v1/applications/%2e%2e/%2e%2e/admin/refunds', // the reviewer's payload: resolves to /api/admin/refunds
    '/api/v1/x/%2E%2e/y',
    '/api/v1/a/.%2e/b',
    '/api/v1/a/%2e./b',
    '/api/v1/a/%2E/b',
    '/api/v1/a%2fb',
    '/api/v1/a%2Fb',
    '/api/v1/a%5cb',
    '/api/v1/a%5Cb',
    "/api/v1/q?name=O'Brien", // the parser would re-encode the query: what is sent must be what was written
  ];

  it.each(TRAVERSALS)('refuses %s (encoded dot segment, separator or normalization)', async (path) => {
    const { impl, calls } = fakeFetch();
    const client = createApiClient({ origin: ORIGIN, fetch: impl });
    expect(() => assertApiPath(path)).toThrow(TypeError);
    await expect(client.post(path as ApiPath, { amount: 1 })).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it('failing control: the payload really escapes /api/v1/ and passed the old character and literal-dot check', () => {
    const payload = TRAVERSALS[0] ?? '';
    expect(new URL(payload, ORIGIN).pathname).toBe('/api/admin/refunds');
    // the pre-fix guard, verbatim: it accepted the payload (so the refusal above is the new check, not the allowlist)
    const legacy = (path: string): boolean => {
      const pathname = path.split('?')[0] ?? '';
      return (
        /^\/api\/v1\/[A-Za-z0-9\-._~%!$&'()*+,;=:@/?]*$/.test(path) &&
        !pathname.includes('//') &&
        !/(^|\/)\.{1,2}(\/|$)/.test(pathname)
      );
    };
    expect(TRAVERSALS.slice(0, 4).every(legacy)).toBe(true);
  });

  it('accepts ordinary paths and queries unchanged', () => {
    for (const path of [
      '/api/v1/me',
      '/api/v1/applications/3f2a/withdraw',
      '/api/v1/a.b/c?x=1&y=%20z',
      '/api/v1/a%20b',
    ])
      expect(() => assertApiPath(path)).not.toThrow();
  });

  it('sends same-origin credentials, refuses redirects and accepts JSON', async () => {
    const { impl, calls } = fakeFetch(json(200, { ok: true }));
    const client = createApiClient({ origin: ORIGIN, fetch: impl });
    await expect(client.get(apiPath`/api/v1/me?x=1`)).resolves.toEqual({ ok: true });
    expect(calls[0]?.[0]).toBe(`${ORIGIN}/api/v1/me?x=1`);
    expect(calls[0]?.[1]).toMatchObject({
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'error',
      referrerPolicy: 'no-referrer', // MED-1: no Referer, so a capability URL never leaves in a header
    });
    expect(headerOf(calls[0], 'accept')).toBe('application/json');
  });
});

describe('apiPath: the one way to put a runtime value into an API path (HIGH-2)', () => {
  it('encodes every interpolation, so a route param can never add a segment', () => {
    const id = '%2e%2e';
    expect(apiPath`/api/v1/applications/${id}/withdraw`).toBe('/api/v1/applications/%252e%252e/withdraw');
    expect(apiPath`/api/v1/applications/${'a b'}/x`).toBe('/api/v1/applications/a%20b/x');
    expect(apiPath`/api/v1/orders/${42}`).toBe('/api/v1/orders/42');
    expect(apiPath`/api/v1/applications/${'..%2f'}`).toBe('/api/v1/applications/..%252f'); // a literal name, not a traversal
    expect(apiPath`/api/v1/search?q=${"O'Brien & co/x"}`).toBe('/api/v1/search?q=O%27Brien%20%26%20co%2Fx');
  });

  it.each(['..', '.', '', 'a/b', '/', 'a\\b'])('refuses %j as a path segment value', (value) => {
    expect(() => apiPath`/api/v1/applications/${value}/withdraw`).toThrow(TypeError);
  });

  it('checks the literal parts too', () => {
    expect(() => apiPath`/api/v2/${'x'}`).toThrow(TypeError);
    expect(() => apiPath`/api/v1/../admin/${'x'}`).toThrow(TypeError);
    expect(() => apiPath`/api/v1/a#b`).toThrow(TypeError);
    expect(() => apiPath`/api/v1/a?x=${'1'}?y`).toThrow(TypeError);
  });
});

// R2 MED-B: a `?` that a once-decoded route param (`%3F` -> `?`) carries into an untagged template moved the authenticated mutation to
// the parent resource (`/x?/withdraw` is `/x` with the query `?/withdraw`). Now the runtime refuses that shape and the type refuses the
// untagged template.
describe('a value that breaks out of its segment with `?` (MED-B)', () => {
  const id = 'x?';
  // eslint-disable-next-line no-restricted-syntax -- the MED-B attack shape itself, built on purpose
  const injected = `/api/v1/applications/${id}/withdraw`;

  it('is refused at runtime before any request leaves', async () => {
    const { impl, calls } = fakeFetch();
    const client = createApiClient({ origin: ORIGIN, fetch: impl });
    expect(() => assertApiPath(injected)).toThrow(TypeError);
    expect(() => assertApiPath('/api/v1/a?b?c')).toThrow(TypeError);
    await expect(client.post(injected as ApiPath, {})).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it('failing control: the browser really sends it to the parent resource', () => {
    const url = new URL(injected, ORIGIN);
    expect(url.pathname).toBe('/api/v1/applications/x');
    expect(url.search).toBe('?/withdraw');
  });

  it('is encoded into its own segment by apiPath', () => {
    expect(apiPath`/api/v1/applications/${id}/withdraw`).toBe('/api/v1/applications/x%3F/withdraw');
  });

  it('is a type error without apiPath (an untagged path is not an ApiPath)', () => {
    const client = createApiClient({ origin: ORIGIN, fetch: fakeFetch().impl });
    /* eslint-disable no-restricted-syntax -- these compile-time controls need the banned shapes */
    // @ts-expect-error a plain string (untagged template, String.raw, concat) is not an ApiPath
    void client.post(`/api/v1/applications/${id}/withdraw`, {}).catch(() => undefined);
    // @ts-expect-error String.raw yields a plain string as well
    void client.get(String.raw`/api/v1/applications/${id}`).catch(() => undefined);
    /* eslint-enable no-restricted-syntax */
  });
});

describe('origin override (NIT-4)', () => {
  it('is refused when it is not the page origin', () => {
    expect(() => createApiClient({ origin: 'https://evil.example' })).toThrow(TypeError);
    expect(() => createApiClient({ origin: ORIGIN })).not.toThrow();
  });
});

describe('in-memory access token (ADR-S-T7-07)', () => {
  it('sends the bearer it holds and nothing when it holds none', async () => {
    const token = createAccessTokenHolder();
    const { impl, calls } = fakeFetch(json(200, {}), json(200, {}));
    const client = createApiClient({ origin: ORIGIN, fetch: impl, token });
    await client.get(apiPath`/api/v1/me`);
    token.set('at-1');
    await client.get(apiPath`/api/v1/me`);
    expect(headerOf(calls[0], 'authorization')).toBeUndefined();
    expect(headerOf(calls[1], 'authorization')).toBe('Bearer at-1');
  });

  it('refreshes once, single-flight, on concurrent 401s and replays each request once', async () => {
    const token = createAccessTokenHolder();
    token.set('stale');
    const refresh = vi.fn(async () => {
      await Promise.resolve();
      token.set('fresh');
      return true;
    });
    const { impl, calls } = fakeFetch(
      json(401, { code: 'UNAUTHENTICATED', status: 401 }),
      json(401, { code: 'UNAUTHENTICATED', status: 401 }),
      json(200, { n: 1 }),
      json(200, { n: 2 }),
    );
    const client = createApiClient({ origin: ORIGIN, fetch: impl, token, refresh });
    const results = await Promise.all([
      client.get(apiPath`/api/v1/a`),
      client.post(apiPath`/api/v1/b`, { x: 1 }),
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(results).toEqual([{ n: 1 }, { n: 2 }]);
    expect(headerOf(calls[2], 'authorization')).toBe('Bearer fresh');
    expect(headerOf(calls[3], 'authorization')).toBe('Bearer fresh');
  });

  it('replays a 401 that arrives after a completed refresh with the new token, without refreshing again (NIT-4)', async () => {
    const token = createAccessTokenHolder();
    token.set('stale');
    const refresh = vi.fn(() => Promise.resolve(true));
    const { impl, calls } = fakeFetch(
      () => {
        // another request's refresh completes while this one is in flight
        token.set('fresh');
        return Promise.resolve(json(401, { code: 'UNAUTHENTICATED', status: 401 }));
      },
      json(200, { ok: true }),
    );
    const client = createApiClient({ origin: ORIGIN, fetch: impl, token, refresh });
    await expect(client.get(apiPath`/api/v1/me`)).resolves.toEqual({ ok: true });
    expect(refresh).not.toHaveBeenCalled();
    expect(headerOf(calls[0], 'authorization')).toBe('Bearer stale');
    expect(headerOf(calls[1], 'authorization')).toBe('Bearer fresh');
  });

  it('surfaces the 401 when the refresh fails, without a second replay', async () => {
    const { impl, calls } = fakeFetch(json(401, { code: 'UNAUTHENTICATED', status: 401, trace_id: 't' }));
    const client = createApiClient({ origin: ORIGIN, fetch: impl, refresh: () => Promise.resolve(false) });
    await expect(client.get(apiPath`/api/v1/me`)).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
      status: 401,
    });
    expect(calls).toHaveLength(1);
  });
});

describe('RFC 9457 problems', () => {
  it('types the server problem, keeps field errors and Retry-After', async () => {
    const problem = {
      type: 'https://prometheusedu.eu/problems/validation',
      title: 'Validation failed',
      status: 422,
      code: 'VALIDATION_FAILED',
      field_errors: [{ path: 'email', message: 'Invalid email' }, { bad: true }],
      trace_id: 'tr-1',
    };
    const { impl } = fakeFetch(json(422, problem, { 'retry-after': '7' }));
    const client = createApiClient({ origin: ORIGIN, fetch: impl });
    const error = await client.post(apiPath`/api/v1/x`, {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiProblemError);
    const p = error as ApiProblemError;
    expect(p.problem).toMatchObject({ code: 'VALIDATION_FAILED', status: 422, trace_id: 'tr-1' });
    expect(p.problem.field_errors).toEqual([{ path: 'email', message: 'Invalid email' }]);
    expect(p.retryAfterSeconds).toBe(7);
    expect(failureView(p)).toEqual({
      status: 422,
      code: 'VALIDATION_FAILED',
      field_errors: [{ path: 'email', message: 'Invalid email' }],
    });
  });

  it('turns a non-problem error body (an edge HTML page) into a synthetic problem by status', async () => {
    const { impl } = fakeFetch(new Response('<html>bad gateway</html>', { status: 404 }));
    const client = createApiClient({ origin: ORIGIN, fetch: impl });
    await expect(client.get(apiPath`/api/v1/x`)).rejects.toMatchObject({
      problem: { code: 'NOT_FOUND', status: 404, type: 'about:blank' },
    });
  });

  it('refuses a 2xx whose body is not JSON instead of passing it on as data', async () => {
    const { impl } = fakeFetch(
      new Response('<html/>', { status: 200, headers: { 'content-type': 'text/html' } }),
    );
    const client = createApiClient({ origin: ORIGIN, fetch: impl });
    await expect(client.get(apiPath`/api/v1/x`)).rejects.toMatchObject({ kind: 'malformed' });
  });

  it('returns undefined for 204 and runs the caller parser on a body', async () => {
    const { impl } = fakeFetch(new Response(null, { status: 204 }), json(200, { id: 'a' }));
    const client = createApiClient({ origin: ORIGIN, fetch: impl });
    await expect(client.post(apiPath`/api/v1/feedback/dismiss`, { prompt: 'p' })).resolves.toBeUndefined();
    const parse = vi.fn((data: unknown) => {
      if (typeof data !== 'object' || data === null || !('id' in data)) throw new Error('shape');
      return data as { id: string };
    });
    await expect(client.get(apiPath`/api/v1/feedback/a`, { parse })).resolves.toEqual({ id: 'a' });
    expect(parse).toHaveBeenCalledOnce();
  });
});

describe('409 PRICE_CHANGED (ADR-S-T7-04)', () => {
  const sha = 'a'.repeat(64);

  it('surfaces the server re-validated totals and their hash, never a client recomputation', async () => {
    const { impl } = fakeFetch(
      json(409, {
        type: 'about:blank',
        title: 'Price changed',
        status: 409,
        code: 'PRICE_CHANGED',
        new_totals: { total_cents: 24900, currency: 'EUR' },
        new_priced_sha256: sha,
        trace_id: 't',
      }),
    );
    const client = createApiClient({ origin: ORIGIN, fetch: impl });
    const error = await client.post(apiPath`/api/v1/checkout/sessions`, {}).catch((e: unknown) => e);
    expect(priceChangeOf(error)).toEqual({
      newTotals: { total_cents: 24900, currency: 'EUR' },
      newPricedSha256: sha,
    });
  });

  it('is null for any other failure and for a PRICE_CHANGED without usable totals', () => {
    const bare = new ApiProblemError({
      type: '',
      title: '',
      status: 409,
      code: 'PRICE_CHANGED',
      trace_id: '',
    });
    const other = new ApiProblemError({
      type: '',
      title: '',
      status: 409,
      code: 'STATE_CONFLICT',
      trace_id: '',
    });
    expect(priceChangeOf(bare)).toBeNull();
    expect(priceChangeOf(other)).toBeNull();
    expect(priceChangeOf(new ApiTransportError('network'))).toBeNull();
  });
});

describe('retry, timeout and abort', () => {
  it('retries an idempotent GET on network failure and 503, then succeeds', async () => {
    const { impl, calls } = fakeFetch(
      new TypeError('fetch failed'),
      json(503, { code: 'SERVICE_UNAVAILABLE', status: 503 }),
      json(200, { ok: 1 }),
    );
    const client = createApiClient({ origin: ORIGIN, fetch: impl, retryDelaysMs: [1, 1] });
    await expect(client.get(apiPath`/api/v1/x`)).resolves.toEqual({ ok: 1 });
    expect(calls).toHaveLength(3);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)('never replays a %s', async (method) => {
    const { impl, calls } = fakeFetch(json(503, { code: 'SERVICE_UNAVAILABLE', status: 503 }));
    const client = createApiClient({ origin: ORIGIN, fetch: impl, retryDelaysMs: [1, 1] });
    await expect(client.request(method, apiPath`/api/v1/x`, {})).rejects.toMatchObject({ status: 503 });
    expect(calls).toHaveLength(1);
  });

  it('stops after the configured retries and surfaces the last failure', async () => {
    const { impl, calls } = fakeFetch(new TypeError('a'), new TypeError('b'), new TypeError('c'));
    const client = createApiClient({ origin: ORIGIN, fetch: impl, retryDelaysMs: [1, 1] });
    await expect(client.get(apiPath`/api/v1/x`)).rejects.toMatchObject({ kind: 'network' });
    expect(calls).toHaveLength(3);
  });

  it('times out an attempt as `timeout`', async () => {
    const hang = (init: RequestInit): Promise<Response> =>
      new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const { impl } = fakeFetch(hang);
    const client = createApiClient({ origin: ORIGIN, fetch: impl, timeoutMs: 5 });
    await expect(client.post(apiPath`/api/v1/x`, {})).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('reports the caller abort as `aborted` and does not retry it', async () => {
    const controller = new AbortController();
    const hang = (init: RequestInit): Promise<Response> =>
      new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        controller.abort();
      });
    const { impl, calls } = fakeFetch(hang);
    const client = createApiClient({ origin: ORIGIN, fetch: impl, retryDelaysMs: [1, 1] });
    await expect(client.get(apiPath`/api/v1/x`, { signal: controller.signal })).rejects.toMatchObject({
      kind: 'aborted',
    });
    expect(calls).toHaveLength(1);
  });

  it('sends the Idempotency-Key and extra headers it is given', async () => {
    const { impl, calls } = fakeFetch(json(201, { id: 'x' }));
    const client = createApiClient({ origin: ORIGIN, fetch: impl, headers: () => ({ 'x-ptn': 'nonce' }) });
    await client.post(apiPath`/api/v1/x`, { a: 1 }, { idempotencyKey: 'k-1' });
    expect(headerOf(calls[0], 'idempotency-key')).toBe('k-1');
    expect(headerOf(calls[0], 'x-ptn')).toBe('nonce');
    expect(headerOf(calls[0], 'content-type')).toBe('application/json');
    expect(calls[0]?.[1]?.body).toBe('{"a":1}');
  });
});
