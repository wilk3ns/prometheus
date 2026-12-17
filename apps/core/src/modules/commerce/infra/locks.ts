import { sql, type Selectable } from 'kysely';
import type { DB } from '@prometheus/db';
import type { Trx } from './commerce-runner.js';
import { recordL1 } from './lock-set.js';
import { directRowLocks, type RowLocks } from './row-locks.js';

/**
 * Row locks of the commerce lock hierarchy (ENG-T4 §4.1 item 3): `L0 mutex -> L1 applicant -> L2 order -> ... `.
 * L1 is `FOR NO KEY UPDATE` (the REJECTED gate and D3b exclude each other through it). Taking L1 after L2 is
 * forbidden (M-12): callers resolve the applicant id from an UNLOCKED read, lock L1, then L2, and re-read.
 */
export async function lockApplicant(
  trx: Trx,
  applicantId: string,
  rowLocks: RowLocks = directRowLocks,
): Promise<boolean> {
  const found = await rowLocks.applicant(trx, applicantId);
  if (found) recordL1(trx, applicantId);
  return found;
}

/** The applicant id of an order, read WITHOUT a lock (to take L1 before L2). `undefined` = no such order. */
export async function applicantOfOrder(trx: Trx, orderId: string): Promise<string | null | undefined> {
  const r = await trx
    .selectFrom('commerce.order')
    .select('applicant_id')
    .where('id', '=', orderId)
    .executeTakeFirst();
  return r === undefined ? undefined : r.applicant_id;
}

/**
 * L2: the order row `FOR UPDATE`, the ONLY way production code locks an order. Returns the locked status, `undefined`
 * when there is no such order. Every other read of the row happens after it (READ COMMITTED sees the latest commit).
 */
export async function lockOrder(
  trx: Trx,
  orderId: string,
  rowLocks: RowLocks = directRowLocks,
): Promise<{ readonly status: string } | undefined> {
  const status = await rowLocks.orderStatus(trx, orderId);
  return status === undefined ? undefined : { status };
}

/** L1 then L2 for an order: `false` when the order does not exist. */
export async function lockApplicantAndOrder(
  trx: Trx,
  orderId: string,
  rowLocks: RowLocks = directRowLocks,
): Promise<boolean> {
  const applicant = await applicantOfOrder(trx, orderId);
  if (applicant === undefined) return false;
  if (applicant !== null) await lockApplicant(trx, applicant, rowLocks);
  return (await lockOrder(trx, orderId, rowLocks)) !== undefined;
}

/** L3: a parent pay link row `FOR UPDATE` (after its order, L2). `live` is evaluated on the database clock. */
export async function lockPayLink(
  trx: Trx,
  linkId: string,
): Promise<{ readonly status: string; readonly live: boolean } | undefined> {
  return trx
    .selectFrom('commerce.parent_pay_link')
    .select(['status', sql<boolean>`expires_at > now()`.as('live')])
    .where('id', '=', linkId)
    .forUpdate()
    .executeTakeFirst();
}

/** L5: an order item row `FOR UPDATE` (after its application, L4). */
export async function lockItem(
  trx: Trx,
  itemId: string,
): Promise<Selectable<DB['commerce.order_item']> | undefined> {
  return trx
    .selectFrom('commerce.order_item')
    .selectAll()
    .where('id', '=', itemId)
    .forUpdate()
    .executeTakeFirst();
}

/**
 * L1 in its STRONG form for U-2 D3b: the applicant `FOR UPDATE` conflicts with every writer's `FOR NO KEY UPDATE`
 * (checkout, the REJECTED evidence gate, swaps), so once it is held nobody can add commerce history for the applicant.
 * `false` when the applicant is already gone.
 */
export async function lockApplicantForErasure(trx: Trx, applicantId: string): Promise<boolean> {
  const r = await trx
    .selectFrom('identity.applicant')
    .select('id')
    .where('id', '=', applicantId)
    .forUpdate()
    .executeTakeFirst();
  if (r !== undefined) recordL1(trx, applicantId);
  return r !== undefined;
}

/** L2 for EVERY order of the applicant, in id order (a fixed order cannot deadlock with another multi-order locker). */
export async function lockAllOrdersOf(trx: Trx, applicantId: string): Promise<number> {
  const rows = await trx
    .selectFrom('commerce.order')
    .select('id')
    .where('applicant_id', '=', applicantId)
    .orderBy('id')
    .forUpdate()
    .execute();
  return rows.length;
}
