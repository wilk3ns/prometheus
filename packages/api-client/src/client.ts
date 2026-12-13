import { ApiProblemError, ApiTransportError, toProblem } from './problem.js';
import type { AccessTokenHolder } from './token.js';

/**
 * The typed same-origin fetch every web surface talks to the API through (ADR-S-T7-04/07/10).
 *
 *  - Same origin only: a path is `/api/v1/...` on the page's own origin (the edge routes it; there is no CORS). An absolute URL, a
 *    protocol-relative path or a dot segment is a programming error and throws before any request leaves.
 *  - Bearer from the in-memory `AccessTokenHolder` (never storage); one single-flight `refresh` and one replay on a 401.
 *  - Every attempt has a timeout and honours the caller's `AbortSignal`.
 *  - Only GET is retried (network failure, timeout, 502/503/504), with a short back-off; a mutation is never replayed by this client,
 *    because the server, not a retry loop, owns idempotency (`Idempotency-Key`).
 *  - Errors are typed: `ApiProblemError` (RFC 9457, including 409 PRICE_CHANGED with its new totals) or `ApiTransportError`.
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface ApiClientOptions {
  /** Defaults to `location.origin`. Tests pass one explicitly. */
  readonly origin?: string;
  /** Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Per attempt; default 15 s. */
  readonly timeoutMs?: number;
  readonly token?: AccessTokenHolder;
  /**
   * Obtains a fresh access token (ADR-S-T7-07 refresh route) and stores it in `token`; resolves `true` when a new token is in place.
   * Called at most once at a time, whatever the number of concurrent 401s.
   */
  readonly refresh?: () => Promise<boolean>;
  /** Extra headers on every request (e.g. pay.'s `X-PTN`). */
  readonly headers?: () => Readonly<Record<string, string>> | undefined;
  /** Back-off before each GET retry; default [300, 900] ms (two retries). */
  readonly retryDelaysMs?: readonly number[];
}

export interface RequestOptions<T> {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Sent as `Idempotency-Key` (mutations the server deduplicates). */
  readonly idempotencyKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Validates and narrows the decoded body (e.g. a contracts schema's `parse`). Without it the body is trusted as `T`. */
  readonly parse?: (data: unknown) => T;
}

export interface ApiClient {
  request<T = unknown>(
    method: HttpMethod,
    path: string,
    body?: unknown,
    options?: RequestOptions<T>,
  ): Promise<T>;
  get<T = unknown>(path: string, options?: RequestOptions<T>): Promise<T>;
  post<T = unknown>(path: string, body?: unknown, options?: RequestOptions<T>): Promise<T>;
  put<T = unknown>(path: string, body?: unknown, options?: RequestOptions<T>): Promise<T>;
  patch<T = unknown>(path: string, body?: unknown, options?: RequestOptions<T>): Promise<T>;
  delete<T = unknown>(path: string, options?: RequestOptions<T>): Promise<T>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [300, 900];
const RETRYABLE_STATUS = new Set([502, 503, 504]);

/** `/api/v1/` followed by URL path/query characters only. */
const API_PATH = /^\/api\/v1\/[A-Za-z0-9\-._~%!$&'()*+,;=:@/?]*$/;

/** Throws on anything that is not a same-origin API path: the request never leaves (ADR-S-T7-10). */
export function assertApiPath(path: string): void {
  const pathname = path.split('?')[0] ?? '';
  if (!API_PATH.test(path) || pathname.includes('//') || /(^|\/)\.{1,2}(\/|$)/.test(pathname))
    throw new TypeError(`not a same-origin API path: ${path.slice(0, 80)}`);
}

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
  readonly malformed: boolean;
}

function retryAfterSeconds(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (raw === null || !/^\d{1,6}$/.test(raw.trim())) return undefined;
  return Number(raw.trim());
}

const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new ApiTransportError('aborted'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ApiTransportError('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  let refreshing: Promise<boolean> | null = null;

  const origin = (): string => options.origin ?? globalThis.location.origin;

  function refreshOnce(): Promise<boolean> {
    const refresh = options.refresh;
    if (refresh === undefined) return Promise.resolve(false);
    refreshing ??= refresh()
      .catch(() => false)
      .finally(() => {
        refreshing = null;
      });
    return refreshing;
  }

  /** One HTTP exchange, body included, under one timeout. */
  async function exchange(
    url: string,
    init: RequestInit,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<Answer> {
    if (signal?.aborted === true) throw new ApiTransportError('aborted');
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = (): void => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await fetchImpl(url, { ...init, signal: controller.signal });
      const text = await response.text();
      const json = (response.headers.get('content-type') ?? '').includes('json');
      let body: unknown = undefined;
      let malformed = false;
      if (text !== '') {
        if (json) {
          try {
            body = JSON.parse(text);
          } catch {
            malformed = true;
          }
        } else {
          malformed = true;
        }
      }
      return { status: response.status, headers: response.headers, body, malformed };
    } catch (cause) {
      if (cause instanceof ApiTransportError) throw cause;
      // read through a call: the guard above narrowed `aborted`, but the caller may have aborted while the fetch was in flight
      const callerAborted = isAborted(signal);
      throw new ApiTransportError(timedOut ? 'timeout' : callerAborted ? 'aborted' : 'network', { cause });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function request<T>(
    method: HttpMethod,
    path: string,
    body?: unknown,
    req: RequestOptions<T> = {},
  ): Promise<T> {
    assertApiPath(path);
    const base = origin();
    const url = new URL(path, base);
    if (url.origin !== new URL(base).origin) throw new TypeError('cross-origin API request refused');

    const build = (): RequestInit => {
      const headers: Record<string, string> = {
        accept: 'application/json',
        ...options.headers?.(),
        ...req.headers,
      };
      const token = options.token?.get() ?? null;
      if (token !== null) headers['authorization'] = `Bearer ${token}`;
      if (req.idempotencyKey !== undefined) headers['idempotency-key'] = req.idempotencyKey;
      const init: RequestInit = { method, headers, credentials: 'same-origin', redirect: 'error' };
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      return init;
    };

    const timeoutMs = req.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let refreshed = false;
    let retries = 0;
    for (;;) {
      let answer: Answer;
      try {
        answer = await exchange(url.href, build(), req.signal, timeoutMs);
      } catch (error) {
        const transient =
          error instanceof ApiTransportError && (error.kind === 'network' || error.kind === 'timeout');
        const delay = retryDelays[retries];
        if (method === 'GET' && transient && delay !== undefined) {
          retries += 1;
          await sleep(delay, req.signal);
          continue;
        }
        throw error;
      }

      if (answer.status === 401 && !refreshed && options.refresh !== undefined) {
        refreshed = true;
        if (await refreshOnce()) continue;
      }

      if (answer.status >= 200 && answer.status < 300) {
        if (answer.malformed) throw new ApiTransportError('malformed');
        return req.parse === undefined ? (answer.body as T) : req.parse(answer.body);
      }

      const delay = retryDelays[retries];
      if (method === 'GET' && RETRYABLE_STATUS.has(answer.status) && delay !== undefined) {
        retries += 1;
        await sleep(delay, req.signal);
        continue;
      }
      const status = answer.status >= 400 && answer.status <= 599 ? answer.status : 502;
      throw new ApiProblemError(toProblem(status, answer.body), retryAfterSeconds(answer.headers));
    }
  }

  return {
    request,
    get: (path, req) => request('GET', path, undefined, req),
    post: (path, body, req) => request('POST', path, body, req),
    put: (path, body, req) => request('PUT', path, body, req),
    patch: (path, body, req) => request('PATCH', path, body, req),
    delete: (path, req) => request('DELETE', path, undefined, req),
  };
}
