import type { ErrorCode, FieldError, ProblemDetails } from '@prometheus/contracts';

/**
 * RFC 9457 problem details on the client (ENG-T3 §3.1): every non-2xx answer of the API becomes an `ApiProblemError` that carries a
 * `ProblemDetails`; a failure that never produced an HTTP answer becomes an `ApiTransportError`. Nothing here imports a runtime value from
 * `@prometheus/contracts`, so zod never reaches a browser bundle through this package (pay. 110 KB budget, ADR-S-T7-01).
 */

/** The code the server would have sent for a bare status, used when an answer is not a readable problem document. */
export function fallbackCode(status: number): ErrorCode {
  switch (status) {
    case 400:
    case 422:
      return 'VALIDATION_FAILED';
    case 401:
      return 'UNAUTHENTICATED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'STATE_CONFLICT';
    case 410:
      return 'LINK_GONE';
    case 413:
      return 'PAYLOAD_TOO_LARGE';
    case 429:
      return 'RATE_LIMITED';
    case 502:
    case 503:
    case 504:
      return 'SERVICE_UNAVAILABLE';
    default:
      return status >= 500 ? 'INTERNAL' : 'VALIDATION_FAILED';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function fieldErrorsOf(value: unknown): FieldError[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: FieldError[] = [];
  for (const item of value)
    if (isRecord(item) && typeof item['path'] === 'string' && typeof item['message'] === 'string')
      out.push({ path: item['path'], message: item['message'] });
  return out;
}

/**
 * Reads a decoded JSON body as a problem document. A body that is not one (an edge HTML page, a truncated answer) yields a synthetic
 * problem with the status's fallback code: the caller always gets a typed problem, never a guess dressed up as the server's word.
 */
export function toProblem(status: number, body: unknown): ProblemDetails {
  if (
    isRecord(body) &&
    typeof body['code'] === 'string' &&
    /^[A-Z][A-Z0-9_]{1,63}$/.test(body['code']) &&
    typeof body['status'] === 'number'
  ) {
    const problem: ProblemDetails = {
      type: typeof body['type'] === 'string' ? body['type'] : 'about:blank',
      title: typeof body['title'] === 'string' ? body['title'] : '',
      status,
      // a code this client does not know yet is still the server's code; consumers fall back by status (ui-tokens/problem)
      code: body['code'] as ErrorCode,
      trace_id: typeof body['trace_id'] === 'string' ? body['trace_id'] : '',
    };
    if (typeof body['detail'] === 'string') problem.detail = body['detail'];
    const fieldErrors = fieldErrorsOf(body['field_errors']);
    if (fieldErrors !== undefined) problem.field_errors = fieldErrors;
    if (typeof body['notice_copy_key'] === 'string') problem.notice_copy_key = body['notice_copy_key'];
    if (
      body['blocked_reason'] === 'SETTLEMENT_IN_FLIGHT' ||
      body['blocked_reason'] === 'MANUAL_REFUND_PENDING' ||
      body['blocked_reason'] === 'OPEN_PAYMENT_DISPUTE'
    )
      problem.blocked_reason = body['blocked_reason'];
    if (isRecord(body['new_totals'])) problem.new_totals = body['new_totals'];
    if (typeof body['new_priced_sha256'] === 'string') problem.new_priced_sha256 = body['new_priced_sha256'];
    return problem;
  }
  return { type: 'about:blank', title: '', status, code: fallbackCode(status), trace_id: '' };
}

/** A non-2xx answer of the API. */
export class ApiProblemError extends Error {
  override readonly name = 'ApiProblemError';
  constructor(
    readonly problem: ProblemDetails,
    /** `Retry-After` in seconds, when the answer carried one (429, 503). */
    readonly retryAfterSeconds?: number,
  ) {
    super(`${String(problem.status)} ${problem.code}`);
  }

  get status(): number {
    return this.problem.status;
  }

  get code(): ErrorCode {
    return this.problem.code;
  }
}

/**
 * Why a request produced no usable answer. `aborted` is the caller's own cancellation and is never retried or shown; `malformed` is a
 * 2xx whose body is not the JSON the contract promises (never handed to the caller as data).
 */
export type TransportFailure = 'network' | 'timeout' | 'aborted' | 'malformed';

export class ApiTransportError extends Error {
  override readonly name = 'ApiTransportError';
  constructor(
    readonly kind: TransportFailure,
    options?: { readonly cause?: unknown },
  ) {
    super(`request failed: ${kind}`, options);
  }
}

/** A failure the UI can present (`@prometheus/ui-tokens/problem` reads this shape structurally). */
export type ApiFailure = ApiProblemError | ApiTransportError;

export const isApiFailure = (error: unknown): error is ApiFailure =>
  error instanceof ApiProblemError || error instanceof ApiTransportError;

/** The structural view `@prometheus/ui-tokens/problem` maps to a localized message. */
export function failureView(error: unknown): {
  readonly status?: number;
  readonly code?: string;
  readonly kind?: TransportFailure;
  readonly field_errors?: readonly FieldError[];
  readonly notice_copy_key?: string;
  readonly blocked_reason?: string;
} {
  if (error instanceof ApiTransportError) return { kind: error.kind };
  if (error instanceof ApiProblemError) {
    const { status, code, field_errors, notice_copy_key, blocked_reason } = error.problem;
    return {
      status,
      code,
      ...(field_errors === undefined ? {} : { field_errors }),
      ...(notice_copy_key === undefined ? {} : { notice_copy_key }),
      ...(blocked_reason === undefined ? {} : { blocked_reason }),
    };
  }
  return { kind: 'network' };
}

/** ADR-S-T7-04: the re-validated totals a 409 PRICE_CHANGED carries. The UI renders them and asks the payer to confirm again. */
export interface PriceChange {
  readonly newTotals: Readonly<Record<string, unknown>>;
  readonly newPricedSha256: string;
}

/** The price change a failure carries, or `null` when it is not a usable 409 PRICE_CHANGED (never a client-side recomputation). */
export function priceChangeOf(error: unknown): PriceChange | null {
  if (!(error instanceof ApiProblemError) || error.problem.code !== 'PRICE_CHANGED') return null;
  const { new_totals, new_priced_sha256 } = error.problem;
  if (
    new_totals === undefined ||
    new_priced_sha256 === undefined ||
    !/^[0-9a-f]{64}$/.test(new_priced_sha256)
  )
    return null;
  return { newTotals: new_totals, newPricedSha256: new_priced_sha256 };
}
