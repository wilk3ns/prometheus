import type { NewOrderOutcome } from '../app/ports.js';

export type RefusedOrder = Exclude<NewOrderOutcome, { kind: 'CREATED' }>;

/** Thrown inside the order transaction so that a refusal leaves it; the store turns it back into the outcome. */
export class OrderRefused extends Error {
  constructor(readonly outcome: RefusedOrder) {
    super(`order refused: ${outcome.kind}`);
  }
}

/**
 * Only a created order commits. A refused request changes nothing: the inline close of the buyer's earlier cart (and its released seat
 * and revoked parent link) is rolled back with everything else the transaction wrote.
 */
export function commitOnlyCreated(outcome: NewOrderOutcome): NewOrderOutcome {
  if (outcome.kind !== 'CREATED') throw new OrderRefused(outcome);
  return outcome;
}
