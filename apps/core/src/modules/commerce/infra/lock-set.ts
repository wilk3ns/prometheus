import type { DB } from '@prometheus/db';
import type { Transaction } from 'kysely';

/**
 * H6 (TECH_CONSULT-9): the lock set of every transaction that transitions a credit head or a `cac_payout` owned by
 * applicant X (T-SCEN, T-REFUND, WF-09 vest and its re-arm, T-SWAP, T-PAID rule 10, the MRZ reconcile):
 *
 *   1. L0 (taken by the runner);
 *   2. UNLOCKED reads of the scope: the orders and PaymentIntents of the lineage, the buyer(s) and the referrers whose
 *      rewards hang off those orders;
 *   3. L1 = {buyers} U {referrers} `FOR NO KEY UPDATE`, ascending UUID (an erased owner has no row: dropped);
 *   4. L2 = every scope order `FOR UPDATE`, ascending UUID;
 *   5. the scope is READ AGAIN under the locks; a different answer is {@link LockSetChanged} (the runner retries the
 *      whole transaction, at most twice, then answers 409). Under the global L0 it cannot happen: the check exists so
 *      that removing L0 later cannot silently void the ordering (M-12: no L1 after L2).
 *
 * The held-L1 registry below is the M-12 tracer: {@link assertOwnerLocked} is called by every credit transition, and a
 * transition of a head whose owner this transaction did not lock throws instead of touching the ledger.
 */
type Trx = Transaction<DB>;

export class LockSetChanged extends Error {
  override readonly name = 'LockSetChanged';
}

export class CreditOwnerNotLockedError extends Error {
  override readonly name = 'CreditOwnerNotLockedError';
  constructor(readonly ownerId: string) {
    super('a credit head or payout of an applicant is transitioned without holding that applicant (L1)');
  }
}

const heldL1 = new WeakMap<object, Set<string>>();

/** Records that this transaction holds L1 of `applicantId` (every L1 lock taker calls it). */
export function recordL1(trx: Trx, applicantId: string): void {
  const set = heldL1.get(trx) ?? new Set<string>();
  set.add(applicantId);
  heldL1.set(trx, set);
}

function heldOwners(trx: Trx): ReadonlySet<string> {
  return heldL1.get(trx) ?? new Set<string>();
}

export function assertOwnerLocked(trx: Trx, ownerId: string): void {
  if (!heldOwners(trx).has(ownerId)) throw new CreditOwnerNotLockedError(ownerId);
}

/** L1 for each id, ascending; returns the ids that EXIST (an erased applicant has no row and is dropped). */
export async function lockApplicantsAsc(trx: Trx, ids: Iterable<string>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const id of [...new Set(ids)].sort()) {
    const r = await trx
      .selectFrom('identity.applicant')
      .select('id')
      .where('id', '=', id)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (r !== undefined) {
      out.add(id);
      recordL1(trx, id);
    }
  }
  return out;
}

/** L2 for each id, ascending; returns the ids that exist. */
export async function lockOrdersAsc(trx: Trx, ids: Iterable<string>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const id of [...new Set(ids)].sort()) {
    const r = await trx
      .selectFrom('commerce.order')
      .select('id')
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (r !== undefined) out.add(id);
  }
  return out;
}

/** The applicants whose heads or payouts hang off `orderIds`: buyers, promo owners and reward holders. Never locks. */
export async function readOwnersOfOrders(trx: Trx, orderIds: readonly string[]): Promise<Set<string>> {
  const owners = new Set<string>();
  if (orderIds.length === 0) return owners;
  const buyers = await trx
    .selectFrom('commerce.order')
    .select(['applicant_id', 'promo_code'])
    .where('id', 'in', [...orderIds])
    .execute();
  const codes = buyers.flatMap((b) => (b.promo_code === null ? [] : [b.promo_code]));
  for (const b of buyers) if (b.applicant_id !== null) owners.add(b.applicant_id);
  if (codes.length > 0) {
    const promo = await trx
      .selectFrom('commerce.promo_code')
      .select('owner_applicant_id')
      .where('code', 'in', codes)
      .where('kind', '=', 'PEER_REFERRAL')
      .execute();
    for (const p of promo) if (p.owner_applicant_id !== null) owners.add(p.owner_applicant_id);
  }
  const heads = await trx
    .selectFrom('commerce.credit_head')
    .select('applicant_id')
    .where('order_id', 'in', [...orderIds])
    .where('reason_code', 'in', ['REFERRAL_EARNED', 'VEST_RESULT'])
    .execute();
  for (const h of heads) if (h.applicant_id !== null) owners.add(h.applicant_id);
  return owners;
}
