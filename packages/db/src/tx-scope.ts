import type { Transaction } from 'kysely';
import type { DB } from './generated/db.js';

declare const txBrand: unique symbol;
/**
 * An opaque handle on an open database transaction. Application layers that must pass "the transaction" between modules (the U-2
 * eraser hands its commerce transaction to the identity store) name this type instead of Kysely's, so the layer holds no vendor
 * import; only an infra adapter turns it back with {@link toKysely}.
 */
export interface TxScope {
  readonly [txBrand]: true;
}

export const asTxScope = (trx: Transaction<DB>): TxScope => trx as unknown as TxScope;
export const toKysely = (tx: TxScope): Transaction<DB> => tx as unknown as Transaction<DB>;
