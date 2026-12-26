import { ApiError } from '@prometheus/contracts';
import type { HoldOrigin } from '../domain/campaign-hold.js';
import type { Buyer, NewOrderOutcome, OpenOrderScope, OrderStore, QuoteRow } from './ports.js';

/**
 * T-CREATE guard (ENG-T5 section 3.1, M-C-4): an account whose erasure is under way starts NOTHING, and above all closes
 * nothing: the check runs BEFORE `closeOpenOrders`. (The authoritative twin is the locked re-check inside the order
 * transaction; this one keeps a refused request from side effects.) A named function so a removal control can drop it.
 */
export function assertNotDeleting(buyer: Pick<Buyer, 'deletionRequested'>): void {
  if (buyer.deletionRequested) throw new ApiError('STATE_CONFLICT', 'the account is being deleted');
}

export type RefusalBeforeClose = Extract<
  NewOrderOutcome,
  { kind: 'PRICING_FAILED' | 'PRICE_CHANGED' | 'HUMAN_CHECK_REQUIRED' }
>;

/**
 * Refuses a create BEFORE the orders it replaces are closed, whenever that close could not be rolled back: a CART order with an intent
 * (cancelled at the vendor), or any open upgrade of the same application (closed in a transaction of its own). The price is the one with
 * the replaced orders already closed, as in the quote and in the order transaction, and the refusals come in the store's order.
 * Advisory: an unlocked read that can refuse but never grant; the order transaction checks everything again under its locks.
 */
export async function refusalBeforeClose(
  orders: Pick<OrderStore, 'openOrders' | 'price'>,
  request: {
    readonly buyer: Buyer;
    readonly quote: QuoteRow;
    readonly scope: OpenOrderScope;
    readonly origin: HoldOrigin;
    readonly humanVerified: boolean;
  },
): Promise<RefusalBeforeClose | undefined> {
  const { buyer, quote, scope } = request;
  const open = await orders.openOrders(buyer.applicantId, scope);
  if (!open.some((o) => scope.kind === 'SWAP_DELTA' || o.hasIntent)) return undefined;
  const priced = await orders.price(
    buyer,
    quote.inputs,
    open.map((o) => o.id),
    request.origin,
  );
  if (!priced.ok) return { kind: 'PRICING_FAILED', failure: priced.failure };
  if (priced.cart.pricedSha256 !== quote.pricedSha256) return { kind: 'PRICE_CHANGED', cart: priced.cart };
  if (priced.cart.priced.campaign !== null && !request.humanVerified) return { kind: 'HUMAN_CHECK_REQUIRED' };
  return undefined;
}
