import type { CreditType } from '@prometheus/contracts';
import type { DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import { scheduleTimerIn } from '../../apps/index.js';
import type { CreditAllocation } from '../domain/pricing.js';
import { assertOwnerLocked } from './lock-set.js';

/**
 * The ONLY write path into `commerce.credit_ledger`: the SECURITY DEFINER functions of migration 0005 (app_core has
 * no INSERT / UPDATE / DELETE on the table; the append-only trigger and the deferred leaf-conservation constraint
 * trigger back them up). Callers run inside a COMMERCE transaction (READ COMMITTED under the L0 mutex). The season
 * PROMO_CREDIT cap (EUR 150) is owned by L0 ALONE: every promo-root creator runs in T-PAID, so the cap read and the root
 * insert are never concurrent; the cap trigger is a read-then-insert and is NOT exact on its own. Any promo-root writer
 * outside T-PAID needs an ADR and its own cap owner. Head uniqueness (`supersedes_id` / `split_from_id` UNIQUE) is a
 * DB constraint and holds regardless of the lock.
 */
type Trx = Transaction<DB>;

export type CreditStatus =
  | 'PENDING_VEST'
  | 'PENDING_PASSPORT_MRZ'
  | 'HELD_SIBLING_REVIEW'
  | 'AVAILABLE'
  | 'RESERVED'
  | 'CONSUMED'
  | 'CLAWED_BACK'
  | 'EXPIRED';

export interface CreditEarn {
  readonly applicantId: string;
  readonly creditType: CreditType;
  readonly initialStatus: 'PENDING_VEST' | 'AVAILABLE';
  readonly amountCents: bigint;
  readonly seasonCode: string;
  readonly reasonCode:
    | 'PRE_PREFILL_SWAP_CREDIT'
    | 'INELIGIBLE_POST_PAYMENT'
    | 'REFERRAL_EARNED'
    | 'SCENARIO_A'
    | 'SCENARIO_D'
    | 'OPS_CORRECTION';
  readonly orderId?: string;
  readonly orderItemId?: string;
  readonly justification?: string;
}

export async function creditEarnIn(trx: Trx, ids: IdGen, e: CreditEarn): Promise<string> {
  const id = ids.next();
  await sql`SELECT commerce.credit_earn(
      ${id}::uuid, ${e.applicantId}::uuid, ${e.creditType}, ${e.initialStatus}, ${e.amountCents.toString()}::bigint,
      ${e.seasonCode}::varchar, ${e.reasonCode}, ${e.orderId ?? null}::uuid, ${e.orderItemId ?? null}::uuid,
      ${e.justification ?? null}::text)`.execute(trx);
  return id;
}

/** Reserves each allocation (FIFO heads chosen by the waterfall) for `orderId`; a partial take splits the head. */
export async function reserveAllocationsIn(
  trx: Trx,
  ids: IdGen,
  orderId: string,
  allocations: readonly CreditAllocation[],
): Promise<void> {
  for (const a of allocations) {
    await sql`SELECT commerce.credit_reserve(
        ${a.headId}::uuid, ${ids.next()}::uuid, ${ids.next()}::uuid, ${a.amount.toString()}::bigint, ${orderId}::uuid)`.execute(
      trx,
    );
  }
}

export async function releaseForOrderIn(trx: Trx, orderId: string): Promise<number> {
  const { rows } = await sql<{
    n: number;
  }>`SELECT commerce.credit_release_for_order(${orderId}::uuid) AS n`.execute(trx);
  return rows[0]?.n ?? 0;
}

export async function consumeForOrderIn(trx: Trx, orderId: string): Promise<number> {
  const { rows } = await sql<{
    n: number;
  }>`SELECT commerce.credit_consume_for_order(${orderId}::uuid) AS n`.execute(trx);
  return rows[0]?.n ?? 0;
}

/** The applicant who owns a ledger row (a head or its root share the owner). */
async function ownerOfEntry(trx: Trx, entryId: string): Promise<string | undefined> {
  const r = await trx
    .selectFrom('commerce.credit_ledger')
    .select('applicant_id')
    .where('id', '=', entryId)
    .executeTakeFirst();
  return r?.applicant_id;
}

/**
 * Every transition asserts that THIS transaction holds L1 of the head's owner (H6 / M-12 tracer): a path that forgot a
 * referrer in its lock set fails here instead of moving someone else's credit under a lock it never took.
 */
export async function creditTransitionIn(
  trx: Trx,
  ids: IdGen,
  headId: string,
  to: CreditStatus,
  reasonCode: 'VEST_RESULT' | 'EXPIRY' | 'OPS_CORRECTION',
  justification?: string,
): Promise<string> {
  const owner = await ownerOfEntry(trx, headId);
  if (owner !== undefined) assertOwnerLocked(trx, owner);
  const id = ids.next();
  await sql`SELECT commerce.credit_transition(
      ${headId}::uuid, ${id}::uuid, ${to}, ${reasonCode}, ${justification ?? null}::text)`.execute(trx);
  return id;
}

/**
 * Caps a head's clawback at `capCents` (`R-14`): a head larger than the cap is split, the clawed part is
 * `CLAWED_BACK` and the rest stays `AVAILABLE` (`PARTIAL_REMAINDER`). Returns the cents clawed. The head must be
 * `AVAILABLE`; the database function raises `CREDIT_HEAD_NOT_AVAILABLE` (23514) otherwise.
 */
export async function clawbackUpToIn(
  trx: Trx,
  ids: IdGen,
  headId: string,
  capCents: bigint,
  justification: string,
): Promise<bigint> {
  const owner = await ownerOfEntry(trx, headId);
  if (owner !== undefined) assertOwnerLocked(trx, owner);
  const { rows } = await sql<{ taken: string }>`SELECT commerce.credit_clawback_up_to(
      ${headId}::uuid, ${ids.next()}::uuid, ${ids.next()}::uuid, ${capCents.toString()}::bigint,
      ${justification}::text)::text AS taken`.execute(trx);
  return BigInt(rows[0]?.taken ?? '0');
}

/** The `CREDIT_EXPIRY` timer of a root (fires at the root's own `expires_at`; a +45 d refund extension is R-4's). */
export async function scheduleCreditExpiryIn(trx: Trx, ids: IdGen, rootId: string): Promise<void> {
  const root = await trx
    .selectFrom('commerce.credit_ledger')
    .select('expires_at')
    .where('id', '=', rootId)
    .executeTakeFirstOrThrow();
  await scheduleTimerIn(trx, ids, {
    kind: 'CREDIT_EXPIRY',
    dedupeKey: `credit-expiry:${rootId}`,
    targetId: rootId,
    runAt: root.expires_at,
  });
}

export interface HeadRow {
  readonly id: string;
  readonly rootId: string;
  readonly status: CreditStatus;
  readonly amount: bigint;
  readonly applicantId: string;
  readonly orderId: string | null;
  readonly expiresAt: Date;
}

export async function headsOfRootIn(trx: Trx, rootId: string): Promise<HeadRow[]> {
  const rows = await trx
    .selectFrom('commerce.credit_head')
    .select(['id', 'root_id', 'status', 'amount_eur_cents', 'applicant_id', 'order_id', 'expires_at'])
    .where('root_id', '=', rootId)
    .execute();
  return rows.flatMap((r) =>
    r.id === null ||
    r.root_id === null ||
    r.status === null ||
    r.amount_eur_cents === null ||
    r.applicant_id === null ||
    r.expires_at === null
      ? []
      : [
          {
            id: r.id,
            rootId: r.root_id,
            status: r.status as CreditStatus,
            amount: BigInt(r.amount_eur_cents),
            applicantId: r.applicant_id,
            orderId: r.order_id,
            expiresAt: r.expires_at,
          },
        ],
  );
}

/** Sum of the originating PROMO_CREDIT roots of an applicant in a season (the GR-TAX-008 cap basis). */
export async function seasonPromoRootsIn(trx: Trx, applicantId: string, seasonCode: string): Promise<bigint> {
  const r = await trx
    .selectFrom('commerce.credit_ledger')
    .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('amount_eur_cents'), sql<string>`0`).as('total'))
    .where('applicant_id', '=', applicantId)
    .where('season_code', '=', seasonCode)
    .where('credit_type', '=', 'PROMO_CREDIT')
    .where(sql<boolean>`root_id = id`)
    .executeTakeFirstOrThrow();
  return BigInt(r.total);
}

/**
 * U-2 (D3b): ends every live head of an erased applicant, appending to the ledger (the ledger is append-only and has
 * no FK to the applicant, so it survives the erasure as a pseudonymous accounting trail). A spendable head EXPIRES, a
 * head still waiting to vest or to be reviewed is CLAWED_BACK (it never became the applicant's to spend). Returns the
 * heads ended, or the RESERVED head that proves an order still holds credit (the caller refuses: not erasable yet).
 */
export async function forfeitApplicantCreditsIn(
  trx: Trx,
  ids: IdGen,
  applicantId: string,
): Promise<{ readonly ended: number } | { readonly reservedHeadId: string }> {
  const heads = await trx
    .selectFrom('commerce.credit_head')
    .select(['id', 'status'])
    .where('applicant_id', '=', applicantId)
    .where('status', 'in', [
      'PENDING_VEST',
      'PENDING_PASSPORT_MRZ',
      'HELD_SIBLING_REVIEW',
      'AVAILABLE',
      'RESERVED',
    ])
    .orderBy('id')
    .execute();
  for (const h of heads) if (h.status === 'RESERVED' && h.id !== null) return { reservedHeadId: h.id };
  let ended = 0;
  for (const h of heads) {
    if (h.id === null) continue;
    if (h.status === 'AVAILABLE') await creditTransitionIn(trx, ids, h.id, 'EXPIRED', 'EXPIRY');
    else await creditTransitionIn(trx, ids, h.id, 'CLAWED_BACK', 'VEST_RESULT');
    ended += 1;
  }
  return { ended };
}

/**
 * The ONLY writer of `commerce.cac_payout.status` transitions from a commerce transaction (H6 tracer): the referee order's
 * buyer must be held (L1) by the caller. `where` picks the payout by id or by the order it hangs off; only rows still in
 * `from` move (CAS), the moved ids are returned.
 */
export async function transitionPayoutsIn(
  trx: Trx,
  where: { readonly payoutId: string } | { readonly refereeOrderId: string },
  from: 'PENDING_VEST',
  to: 'CLAWED_BACK' | 'APPROVED',
): Promise<string[]> {
  const ref = await trx
    .selectFrom('commerce.cac_payout as p')
    .innerJoin('commerce.order as o', 'o.id', 'p.referee_order_id')
    .select('o.applicant_id')
    .$call((q) =>
      'payoutId' in where
        ? q.where('p.id', '=', where.payoutId)
        : q.where('p.referee_order_id', '=', where.refereeOrderId),
    )
    .execute();
  for (const r of ref) if (r.applicant_id !== null) assertOwnerLocked(trx, r.applicant_id);
  const moved = await trx
    .updateTable('commerce.cac_payout')
    .set({ status: to })
    .$call((q) =>
      'payoutId' in where
        ? q.where('id', '=', where.payoutId)
        : q.where('referee_order_id', '=', where.refereeOrderId),
    )
    .where('status', '=', from)
    .returning('id')
    .execute();
  return moved.map((m) => m.id);
}
