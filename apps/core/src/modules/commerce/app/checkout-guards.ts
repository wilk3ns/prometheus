import { ApiError } from '@prometheus/contracts';
import type { Buyer } from './ports.js';

/**
 * T-CREATE guard (ENG-T5 section 3.1, M-C-4): an account whose erasure is under way starts NOTHING, and above all closes
 * nothing: the check runs BEFORE `closeOpenOrders`. (The authoritative twin is the locked re-check inside the order
 * transaction; this one keeps a refused request from side effects.) A named function so a removal control can drop it.
 */
export function assertNotDeleting(buyer: Pick<Buyer, 'deletionRequested'>): void {
  if (buyer.deletionRequested) throw new ApiError('STATE_CONFLICT', 'the account is being deleted');
}
