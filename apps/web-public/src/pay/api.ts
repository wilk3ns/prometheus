import { ApiTransportError, apiPath, type ApiClient } from '@prometheus/api-client';
import type { Attestation, Guardian, Locale, OrderTotals } from '@prometheus/contracts';

/**
 * The parent payment routes (apps/core commerce/http/routes.ts, `aud=pay`; ENG-T4 §4.2): the capability token travels in the POST body of
 * each call and nowhere else. Contracts are types only here (no zod in pay.'s 110 KB bundle); the one answer the page renders money from
 * (`/pay/resolve`) is narrowed by hand before it is trusted; anything without the documented shape is the client's `malformed` failure, shown as
 * an error, never as a half-rendered order.
 */

/**
 * One payable line as `/pay/resolve` states it (PayService.payerLines): integer euro cents, never recomputed here. The parent reads the
 * university and programme names and the official source (T7 M-0.2a, R3a MED-4); `program_id` is an internal key and is never shown.
 */
export interface PayLine {
  readonly program_id: string;
  readonly university_name: string;
  readonly program_name: string;
  /** The programme's official page (`https://` only, checked here), or null when the catalogue has none. */
  readonly source_url: string | null;
  readonly admission_season: string;
  readonly pricing_tier: string | null;
  readonly unit_price_eur_cents: number;
  readonly discount_eur_cents: number;
  readonly effective_cash_eur_cents: number;
}

export type VatBlockState = OrderTotals['vat_block_state'];

/** `POST /api/v1/pay/resolve` 200 (PayService.resolve). */
export interface PayOrder {
  readonly order_ref: string;
  readonly student_full_name: string;
  readonly lines: readonly PayLine[];
  readonly totals: OrderTotals;
  readonly priced_sha256: string;
  readonly vat_block_state: VatBlockState;
  readonly requires_guardian: boolean;
  readonly locale_default: Locale | null;
  readonly expires_at: string;
}

/** `POST /api/v1/pay/status` 200 (PayService.status, contracts `PAY_STATUS_STATES`): the parent's own paid-status read. */
export interface PayStatus {
  readonly state: 'OPEN' | 'PAID' | 'EXPIRED';
  readonly order_ref: string | null;
}

/** `POST /api/v1/pay/checkout` 200 (PayService.checkoutOnce, or an idempotent replay). */
export interface PayCheckoutResult {
  readonly order_ref?: string;
  readonly status?: string;
  readonly priced_sha256?: string;
  readonly payment_intent_client_secret: string | null;
}

export interface PayCheckoutBody {
  readonly locale: Locale;
  readonly priced_sha256: string;
  readonly attestations: readonly Attestation[];
  readonly guardian?: Guardian;
  readonly payer_email?: string;
  readonly idempotency_key: string;
}

const SHA256 = /^[0-9a-f]{64}$/;
const LOCALES: readonly string[] = ['az', 'ru', 'en'];
const VAT_STATES: readonly unknown[] = [
  'BETA_BANK_WITHHOLDING_NOTICE',
  'VAT_18_INCLUDED_BADGE',
  'VAT_INCLUDED',
  null,
];
const TOTAL_KEYS = [
  'list_subtotal_eur_cents',
  'tier1_discount_eur_cents',
  'promo_discount_eur_cents',
  'swap_credit_used_eur_cents',
  'promo_credit_used_eur_cents',
  'gross_eur_cents',
  'vat_eur_cents',
  'net_eur_cents',
  'approx_azn',
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isCents = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const isText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max;

/** A 2xx that is not the documented shape is the API client's `malformed` failure (shown as a retryable error, never as data). */
function fail(what: string): never {
  throw new ApiTransportError('malformed', { cause: new Error(`pay answer: ${what}`) });
}

/** The totals object (also the `new_totals` of a 409 PRICE_CHANGED): every amount an integer, the VAT state one of the four. */
export function parseTotals(data: unknown): OrderTotals {
  if (!isRecord(data)) fail('totals');
  for (const key of TOTAL_KEYS) if (!isCents(data[key])) fail(`totals.${key}`);
  if (!VAT_STATES.includes(data['vat_block_state'])) fail('totals.vat_block_state');
  return data as unknown as OrderTotals;
}

/** An `https://` URL without credentials, or null: anything else is dropped (the link is a convenience, never a reason to fail the order). */
export function officialSource(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? url.href : null;
  } catch {
    return null;
  }
}

const isName = (v: unknown): v is string => typeof v === 'string' && v.length <= 300;

function parseLine(data: unknown): PayLine {
  if (!isRecord(data)) fail('line');
  if (!isText(data['program_id'], 160) || !isText(data['admission_season'], 32)) fail('line ids');
  if (!isName(data['university_name']) || !isName(data['program_name'])) fail('line names');
  if (data['university_name'] === '' && data['program_name'] === '') fail('line names');
  const tier = data['pricing_tier'];
  if (tier !== null && !isText(tier, 8)) fail('line tier');
  for (const key of ['unit_price_eur_cents', 'discount_eur_cents', 'effective_cash_eur_cents'] as const)
    if (!isCents(data[key])) fail(`line.${key}`);
  return { ...(data as unknown as PayLine), source_url: officialSource(data['source_url']) };
}

export function parseOrder(data: unknown): PayOrder {
  if (!isRecord(data)) fail('body');
  if (!isText(data['order_ref'], 64) || !isText(data['student_full_name'], 200)) fail('order identity');
  if (!Array.isArray(data['lines']) || data['lines'].length === 0) fail('lines');
  const lines = data['lines'].map(parseLine);
  const totals = parseTotals(data['totals']);
  if (typeof data['priced_sha256'] !== 'string' || !SHA256.test(data['priced_sha256'])) fail('priced_sha256');
  if (!VAT_STATES.includes(data['vat_block_state'])) fail('vat_block_state');
  if (typeof data['requires_guardian'] !== 'boolean') fail('requires_guardian');
  const locale = data['locale_default'];
  if (locale !== null && locale !== undefined && !(typeof locale === 'string' && LOCALES.includes(locale)))
    fail('locale_default');
  if (typeof data['expires_at'] !== 'string' || Number.isNaN(Date.parse(data['expires_at'])))
    fail('expires_at');
  return {
    order_ref: data['order_ref'],
    student_full_name: data['student_full_name'],
    lines,
    totals,
    priced_sha256: data['priced_sha256'],
    vat_block_state: data['vat_block_state'] as VatBlockState,
    requires_guardian: data['requires_guardian'],
    locale_default: (locale ?? null) as Locale | null,
    expires_at: data['expires_at'],
  };
}

const STATES: readonly unknown[] = ['OPEN', 'PAID', 'EXPIRED'];

export function parseStatus(data: unknown): PayStatus {
  if (!isRecord(data) || !STATES.includes(data['state'])) fail('status');
  const ref = data['order_ref'];
  if (ref !== null && !isText(ref, 64)) fail('status order_ref');
  return { state: data['state'] as PayStatus['state'], order_ref: ref };
}

function parseCheckout(data: unknown): PayCheckoutResult {
  if (!isRecord(data)) fail('checkout body');
  const secret = data['payment_intent_client_secret'];
  if (secret !== null && !isText(secret, 512)) fail('checkout client secret');
  return data as unknown as PayCheckoutResult;
}

export interface PayApi {
  resolve(): Promise<PayOrder>;
  checkout(body: PayCheckoutBody): Promise<PayCheckoutResult>;
  /** `POST /pay/status`: OPEN / PAID / EXPIRED for the paid and processing screens (polled with backoff while the bank settles). */
  status(): Promise<PayStatus>;
  /** `POST /telemetry/parent-session`: the opaque `x-ptn` nonce for this page's events (best effort). */
  parentSession(): Promise<string | null>;
}

/** `token` reads the capability from the entry's closure; it is placed in each body and never kept here. */
export function payApi(client: ApiClient, token: () => string): PayApi {
  return {
    resolve: () => client.post(apiPath`/api/v1/pay/resolve`, { token: token() }, { parse: parseOrder }),
    checkout: (body) =>
      client.post(apiPath`/api/v1/pay/checkout`, { token: token(), ...body }, { parse: parseCheckout }),
    status: () => client.post(apiPath`/api/v1/pay/status`, { token: token() }, { parse: parseStatus }),
    parentSession: async () => {
      const answer = await client.post(apiPath`/api/v1/telemetry/parent-session`, { token: token() });
      const ptn = isRecord(answer) ? answer['ptn'] : undefined;
      return typeof ptn === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(ptn) ? ptn : null;
    },
  };
}
