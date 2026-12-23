import { ApiError } from '@prometheus/contracts';
import type { HoldOrigin } from '../domain/campaign-hold.js';
import type { Buyer, OrderStore, QuoteInputs } from './ports.js';

/**
 * T-CREATE guard (ENG-T5 section 3.1, M-C-4): an account whose erasure is under way starts NOTHING, and above all closes
 * nothing: the check runs BEFORE `closeOpenOrders`. (The authoritative twin is the locked re-check inside the order
 * transaction; this one keeps a refused request from side effects.) A named function so a removal control can drop it.
 */
export function assertNotDeleting(buyer: Pick<Buyer, 'deletionRequested'>): void {
  if (buyer.deletionRequested) throw new ApiError('STATE_CONFLICT', 'the account is being deleted');
}

/**
 * ENG-T8 ADR-S-T8-11 item 1, before anything is closed: a create without a passed Turnstile check whose price (the unlocked, advisory one
 * a quote shows) takes a campaign seat is refused with the buyer's open order untouched. Closing an order that has an intent cannot be
 * rolled back, so this runs first; the rule of the order transaction, under the campaign lock, stays the authority.
 */
export async function assertSeatClaimVerified(
  orders: Pick<OrderStore, 'openOrderIds' | 'price'>,
  request: {
    readonly buyer: Buyer;
    readonly inputs: QuoteInputs;
    readonly origin: HoldOrigin;
    readonly humanVerified: boolean;
  },
): Promise<void> {
  if (request.humanVerified || request.inputs.kind !== 'CART') return;
  const replaced = await orders.openOrderIds(request.buyer.applicantId, { kind: 'CART' });
  const advisory = await orders.price(request.buyer, request.inputs, replaced, request.origin);
  if (advisory.ok && advisory.cart.priced.campaign !== null) throw new ApiError('TURNSTILE_FAILED');
}
