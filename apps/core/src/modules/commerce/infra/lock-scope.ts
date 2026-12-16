import type { DB } from '@prometheus/db';
import type { Transaction } from 'kysely';
import { LockSetChanged, lockApplicantsAsc, lockOrdersAsc, readOwnersOfOrders } from './lock-set.js';
import { directRowLocks, type RowLocks } from './row-locks.js';

type Trx = Transaction<DB>;

/**
 * The H6 lock-set protocol itself (see `lock-set.ts` for the primitives and the tracer). Kept in its own module so a test
 * can remove one primitive (`lockApplicantsAsc` / `lockOrdersAsc`) with `vi.mock` and watch the protocol lose that level.
 */
export interface LockScope {
  /** Orders of the scope (locked L2). */
  readonly orderIds: ReadonlySet<string>;
  /** The applicants of the scope that exist and are locked (L1): buyers and referrers. */
  readonly lockedOwners: ReadonlySet<string>;
  /** Owners that were part of the scope but have no row any more (an erased referrer). */
  readonly missingOwners: ReadonlySet<string>;
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((x) => b.has(x));

/**
 * Takes the H6 lock set for a scope of orders. `seedOrderIds` come from the caller's UNLOCKED reads of its item /
 * lineage; `extraOwners` are applicants the caller already knows (the acting buyer). `onMissing` reports owners that
 * have reward heads but no applicant row (P1 `CREDIT_OWNER_MISSING`).
 */
export async function lockScope(
  trx: Trx,
  seedOrderIds: readonly string[],
  extraOwners: readonly string[],
  onMissing: (ownerIds: readonly string[]) => void,
  rowLocks: RowLocks = directRowLocks,
): Promise<LockScope> {
  const owners0 = new Set([...(await readOwnersOfOrders(trx, seedOrderIds)), ...extraOwners]);
  const lockedOwners = await lockApplicantsAsc(trx, owners0, rowLocks);
  const orders = await lockOrdersAsc(trx, seedOrderIds, rowLocks);
  const owners1 = new Set([...(await readOwnersOfOrders(trx, [...orders])), ...extraOwners]);
  if (!sameSet(owners0, owners1) || !sameSet(new Set(seedOrderIds), orders)) throw new LockSetChanged();
  const missing = new Set([...owners0].filter((o) => !lockedOwners.has(o)));
  if (missing.size > 0) {
    // an erased referrer keeps terminal (forfeited) heads: normal. LIVE heads of an owner with no row are the anomaly (P1).
    const live = await trx
      .selectFrom('commerce.credit_head')
      .select('applicant_id')
      .distinct()
      .where('applicant_id', 'in', [...missing])
      .where('status', 'in', [
        'PENDING_VEST',
        'PENDING_PASSPORT_MRZ',
        'HELD_SIBLING_REVIEW',
        'AVAILABLE',
        'RESERVED',
      ])
      .execute();
    if (live.length > 0) onMissing(live.flatMap((r) => (r.applicant_id === null ? [] : [r.applicant_id])));
  }
  return { orderIds: orders, lockedOwners, missingOwners: missing };
}
