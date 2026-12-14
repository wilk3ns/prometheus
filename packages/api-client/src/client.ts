import { ApiProblemError, ApiTransportError, toProblem } from './problem.js';
import type { AccessTokenHolder } from './token.js';

/**
 * The typed same-origin fetch every web surface talks to the API through (ADR-S-T7-04/07/10).
 *
 *  - Same origin only: a path is `/api/v1/...` on the page's own origin (the edge routes it; there is no CORS). An absolute URL, a
 *    protocol-relative path, a dot segment in any spelling (`..`, `%2e%2e`, `.%2E`) or an encoded separator (`%2f`, `%5c`) is a
 *    programming error and throws before any request leaves; the URL the browser would send must be byte-identical to the path given
 *    (a client-side path traversal can never reach another endpoint, ADR-S-T7-10). Build parameterised paths with `apiPath`.
 *  - No `Referer`: every request goes out with `referrerPolicy: 'no-referrer'` (a pay. capability URL never leaves in a header).
 *  - Bearer from the in-memory `AccessTokenHolder` (never storage); one single-flight `refresh` and one replay on a 401.
 *  - Every attempt has a timeout and honours the caller's `AbortSignal`.
 *  - Only GET is retried (network failure, timeout, 502/503/504), with a short back-off; a mutation is never replayed by this client,
 *    because the server, not a retry loop, owns idempotency (`Idempotency-Key`).
 *  - Errors are typed: `ApiProblemError` (RFC 9457, including 409 PRICE_CHANGED with its new totals) or `ApiTransportError`.
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

declare const API_PATH_BRAND: unique symbol;

/**
 * A same-origin API path built by `apiPath` (R2 MED-B). `request()` and its helpers accept nothing else, so interpolating a runtime value
 * into an API path any other way (an untagged template, `String.raw`, `.concat`, `+`) is a type error, not just a lint finding. The
 * runtime still re-checks every path (`assertApiPath`), so a cast cannot smuggle one through either.
 */
export type ApiPath = string & { readonly [API_PATH_BRAND]: true };

export interface ApiClientOptions {
  /**
   * Defaults to `location.origin`. Only for tests without a page origin (Node, happy-dom on `about:blank`): on a real page any value
   * other than `location.origin` is refused at construction.
   */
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
  /**
   * `fetch` keepalive: the request outlives a navigation of the page (a reload during a cookie rotation still lets the browser store the
   * response's Set-Cookie). Body-less or tiny requests only (the browser caps keepalive bodies at 64 KB).
   */
  readonly keepalive?: boolean;
}

export interface ApiClient {
  request<T = unknown>(
    method: HttpMethod,
    path: ApiPath,
    body?: unknown,
    options?: RequestOptions<T>,
  ): Promise<T>;
  get<T = unknown>(path: ApiPath, options?: RequestOptions<T>): Promise<T>;
  post<T = unknown>(path: ApiPath, body?: unknown, options?: RequestOptions<T>): Promise<T>;
  put<T = unknown>(path: ApiPath, body?: unknown, options?: RequestOptions<T>): Promise<T>;
  patch<T = unknown>(path: ApiPath, body?: unknown, options?: RequestOptions<T>): Promise<T>;
  delete<T = unknown>(path: ApiPath, options?: RequestOptions<T>): Promise<T>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [300, 900];
const RETRYABLE_STATUS = new Set([502, 503, 504]);

/** `/api/v1/` followed by URL path/query characters only. */
const API_PATH = /^\/api\/v1\/[A-Za-z0-9\-._~%!$&'()*+,;=:@/?]*$/;
/** A percent-encoded dot or separator in the path: WHATWG URL treats `%2e` as `.` in dot segments, and the server may decode `%2f`/`%5c`. */
const ENCODED_DOT_OR_SEPARATOR = /%(?:2e|2f|5c)/i;
const API_PREFIX = '/api/v1/';
const PARSE_BASE = 'https://api.invalid';

const refuse = (path: string): never => {
  throw new TypeError(`not a same-origin API path: ${path.slice(0, 80)}`);
};

/**
 * Throws on anything that is not a same-origin API path: the request never leaves (ADR-S-T7-10). Beyond the character allowlist, the path
 * must survive URL parsing unchanged: any normalization (a dot segment in any encoding, a re-encoded character) means the browser would
 * send something other than what the caller wrote, so it is refused.
 */
export function assertApiPath(path: string): void {
  const [pathname = '', ...query] = path.split('?');
  if (
    !API_PATH.test(path) ||
    // MED-B: a raw `?` or `/` after the query mark is a path a value broke out of (`/x?/withdraw` would reach `/x`); a real query value
    // reaches the path only encoded, through `apiPath`
    query.length > 1 ||
    (query[0] ?? '').includes('/') ||
    pathname.includes('//') ||
    /(^|\/)\.{1,2}(\/|$)/.test(pathname) ||
    ENCODED_DOT_OR_SEPARATOR.test(pathname)
  )
    refuse(path);
  const url = new URL(path, PARSE_BASE);
  if (url.origin !== PARSE_BASE || !url.pathname.startsWith(API_PREFIX) || url.pathname + url.search !== path)
    refuse(path);
}

/**
 * Builds an API path, the only constructor of `ApiPath`: `apiPath\`/api/v1/applications/${id}/withdraw\`` (a constant path is
 * `apiPath\`/api/v1/me\``). Every interpolation is `encodeURIComponent`-ed; one in the path part must be a whole, non-empty segment value
 * that is not `.`/`..` and holds no `/` or `\\` (an id is never a path). Interpolations after the `?` are encoded query values. The
 * literal parts may hold one `?` (the query mark) and never a `#`. The result is checked by `assertApiPath`.
 */
export function apiPath(strings: TemplateStringsArray, ...values: readonly (string | number)[]): ApiPath {
  const literal = strings.join('');
  if (literal.includes('#') || literal.split('?').length > 2)
    throw new TypeError(`not an API path template: ${literal.slice(0, 80)}`);
  let out = strings[0] ?? '';
  values.forEach((value, i) => {
    const text = String(value);
    const inQuery = out.includes('?');
    if (!inQuery && (text === '' || text === '.' || text === '..' || /[/\\]/.test(text)))
      throw new TypeError(`not a path segment value: ${text.slice(0, 40)}`);
    // RFC 3986 strict: encodeURIComponent leaves !'()* alone, and the URL parser would re-encode `'` in a query (refused as drift)
    const encoded = encodeURIComponent(text).replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    out += encoded + (strings[i + 1] ?? '');
  });
  assertApiPath(out);
  return out as ApiPath;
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

  // NIT-4: an origin override is a test seam only; on a real page it can never point the client (and its bearer) anywhere else
  const pageOrigin = (globalThis as { location?: Location }).location?.origin;
  if (
    options.origin !== undefined &&
    pageOrigin !== undefined &&
    pageOrigin !== 'null' &&
    options.origin !== pageOrigin
  )
    throw new TypeError('the api-client origin must be the page origin');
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
    path: ApiPath,
    body?: unknown,
    req: RequestOptions<T> = {},
  ): Promise<T> {
    assertApiPath(path);
    const base = origin();
    const url = new URL(path, base);
    if (url.origin !== new URL(base).origin || url.pathname + url.search !== path)
      throw new TypeError('cross-origin API request refused');

    const build = (token: string | null): RequestInit => {
      const headers: Record<string, string> = {
        accept: 'application/json',
        ...options.headers?.(),
        ...req.headers,
      };
      if (token !== null) headers['authorization'] = `Bearer ${token}`;
      if (req.idempotencyKey !== undefined) headers['idempotency-key'] = req.idempotencyKey;
      const init: RequestInit = {
        method,
        headers,
        credentials: 'same-origin',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      };
      if (req.keepalive === true) init.keepalive = true;
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      return init;
    };

    const timeoutMs = req.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let replayed = false;
    let retries = 0;
    for (;;) {
      const sent = options.token?.get() ?? null;
      let answer: Answer;
      try {
        answer = await exchange(url.href, build(sent), req.signal, timeoutMs);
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

      if (answer.status === 401 && !replayed && options.refresh !== undefined) {
        replayed = true;
        // a refresh finished while this request was in flight: replay with the new token instead of refreshing a second time
        if ((options.token?.get() ?? null) !== sent) continue;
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
