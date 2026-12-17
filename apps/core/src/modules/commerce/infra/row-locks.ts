import type { DB } from '@prometheus/db';
import { sql, type Transaction } from 'kysely';

/** The same transaction type as `commerce-runner.ts` `Trx`, declared here so the lock statements do not import the runner (which imports them through `lock-set.ts`). */
type Trx = Transaction<DB>;

/**
 * The row-lock STATEMENTS of the commerce lock hierarchy, as an interface (ENG-T8 A1 H-8). Two implementations:
 *
 *  - {@link directRowLocks}: the statements the core has always sent (`FOR NO KEY UPDATE` / `FOR UPDATE` on the row). Byte-identical to T7: the core's checkout, pay and settle paths and the settlement
 *    CLI use this one and nothing else; the SQL-trace baselines pin it.
 *  - {@link definerRowLocks}: `commerce.api_lock_*` (migration 0034). The ops-api login holds no UPDATE on `identity.applicant` or `commerce.order`, and PostgreSQL needs an UPDATE privilege for
 *    `FOR UPDATE`, so its adapters lock through migrator-owned definers that refuse to run without L0. Only the ops-plane adapters pass it; a forgotten parameter reaches the direct statement and
 *    answers 42501 in the ops integration tests, so the mistake fails closed.
 *
 * The order of the levels never changes (L0 -> L1 -> L2 -> ...): this interface changes WHO sends the lock statement, not which rows are locked or in what order. `recordL1` and the other tracers stay
 * with the callers (`locks.ts`, `lock-set.ts`), so both implementations feed them alike.
 */
export interface RowLocks {
  /** L1: the applicant `FOR NO KEY UPDATE`; `false` when there is no such row. */
  applicant(trx: Trx, applicantId: string): Promise<boolean>;
  /** L2: the order `FOR UPDATE`, answering its status; `undefined` when there is no such order. */
  orderStatus(trx: Trx, orderId: string): Promise<string | undefined>;
  /** L2 for a lock SET (`lockOrdersAsc`): the same lock, answering only whether the row exists. */
  orderExists(trx: Trx, orderId: string): Promise<boolean>;
}

export const directRowLocks: RowLocks = {
  async applicant(trx, applicantId) {
    const r = await trx
      .selectFrom('identity.applicant')
      .select('id')
      .where('id', '=', applicantId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    return r !== undefined;
  },
  async orderStatus(trx, orderId) {
    const r = await trx
      .selectFrom('commerce.order')
      .select('status')
      .where('id', '=', orderId)
      .forUpdate()
      .executeTakeFirst();
    return r?.status;
  },
  async orderExists(trx, orderId) {
    const r = await trx
      .selectFrom('commerce.order')
      .select('id')
      .where('id', '=', orderId)
      .forUpdate()
      .executeTakeFirst();
    return r !== undefined;
  },
};

async function orderStatusViaDefiner(trx: Trx, orderId: string): Promise<string | undefined> {
  const { rows } = await sql<{ status: string | null }>`
    SELECT commerce.api_lock_order(${orderId}::uuid) AS status`.execute(trx);
  return rows[0]?.status ?? undefined;
}

export const definerRowLocks: RowLocks = {
  async applicant(trx, applicantId) {
    const { rows } = await sql<{ locked: boolean }>`
      SELECT commerce.api_lock_applicant(${applicantId}::uuid) AS locked`.execute(trx);
    return rows[0]?.locked === true;
  },
  orderStatus: orderStatusViaDefiner,
  async orderExists(trx, orderId) {
    return (await orderStatusViaDefiner(trx, orderId)) !== undefined;
  },
};
