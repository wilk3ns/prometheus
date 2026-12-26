import { apiPath } from '@prometheus/api-client';
import type {
  Attestation,
  CreateOrderResponse,
  Guardian,
  OrderListResponse,
  OrderRead as ContractOrderRead,
  ParentLinkResponse,
  PaymentSessionResponse,
} from '@prometheus/contracts';

export type { OrderListResponse };
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import type { CartQuote, MatchRow } from '../matches/api';
import { session } from '../session/app-session';

/**
 * The Stage 3 calls of the checkout (apps/core modules/commerce http routes, `aud=app`). The answers have no contracts response schema
 * (CONTRACT_GAP, hand-back): the types below mirror `CheckoutService.createOrder / createParentLink / regenerateLink / order` and
 * `referralLedgerView` at the branch head. The client never computes a price, a discount, a VAT share or an AZN figure: every figure it
 * shows is a field of the server's quote or order, and every write carries an Idempotency-Key.
 */

export type { CartQuote };

/** `POST /orders` (201): the order and, for a chargeable order, the PaymentIntent client secret (never stored, never logged). */
/** The order answers are the contracts' own response types (ENG-T7 M-Q item 8), types only. */
export type CreatedOrder = CreateOrderResponse;
export type ParentLink = ParentLinkResponse;
export type OrderRead = ContractOrderRead;

export interface ReferralLedger {
  readonly code: string | null;
}

/** `POST /cart/quote` over the shortlisted programs (the same quote the cart bar shows; a fresh one per checkout visit). */
export const quoteFor = (rows: readonly MatchRow[]): Promise<CartQuote> =>
  session.api.post<CartQuote>(
    apiPath`/api/v1/cart/quote`,
    {
      kind: 'CART',
      items: rows.map((r) => ({ program_id: r.program_id, admission_season: r.admission_season })),
    },
    { idempotencyKey: crypto.randomUUID() },
  );

export const createOrder = (
  body: {
    readonly quote_id: string;
    readonly locale: UiLocale;
    readonly attestations: readonly Attestation[];
    readonly guardian?: Guardian;
    /** A token of action `checkout`, single-use: required whenever the quote shows a campaign (create-attempt.ts). */
    readonly turnstile_token?: string;
  },
  idempotencyKey: string,
): Promise<CreatedOrder> => session.api.post<CreatedOrder>(apiPath`/api/v1/orders`, body, { idempotencyKey });

export const createParentLink = (
  body: { readonly quote_id: string; readonly locale: UiLocale; readonly turnstile_token?: string },
  idempotencyKey: string,
): Promise<ParentLink> =>
  session.api.post<ParentLink>(apiPath`/api/v1/orders/parent-link`, body, { idempotencyKey });

export const regenerateLink = (orderId: string): Promise<ParentLink> =>
  session.api.post<ParentLink>(apiPath`/api/v1/orders/${orderId}/share-link/regenerate`, undefined, {
    idempotencyKey: crypto.randomUUID(),
  });

export const readOrder = (orderId: string, signal?: AbortSignal): Promise<OrderRead> =>
  session.api.get<OrderRead>(apiPath`/api/v1/orders/${orderId}`, signal === undefined ? {} : { signal });

export const readReferrals = (signal?: AbortSignal): Promise<ReferralLedger> =>
  session.api.get<ReferralLedger>(apiPath`/api/v1/account/referrals`, signal === undefined ? {} : { signal });

/**
 * ENG-T7 M-Q `GET /orders`: the applicant's open orders first, then recent settled ones; `current_open_order_id` is the one open CART order
 * a reload restores (types only, from the contracts).
 */
export const listOrders = (signal?: AbortSignal): Promise<OrderListResponse> =>
  session.api.get<OrderListResponse>(apiPath`/api/v1/orders`, signal === undefined ? {} : { signal });

/** `POST /orders/:id/payment-session`: the SAME PaymentIntent's secret again (after a reload or a 3DS return); never a second order. */
export const paymentSession = (orderId: string): Promise<PaymentSessionResponse> =>
  session.api.post<PaymentSessionResponse>(apiPath`/api/v1/orders/${orderId}/payment-session`, undefined);
