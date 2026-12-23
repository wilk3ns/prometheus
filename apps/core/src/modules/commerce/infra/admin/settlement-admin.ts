import { L0_ACQUIRE_SQL, pgErrorCode, toKysely, type Database, type TxScope } from '@prometheus/db';
import { PaymentProviderError, type PaymentReadPort } from '@prometheus/infra-ports';
import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import {
  evaluateAbort,
  evaluateClaim,
  evaluateRetryNow,
  evaluateSettle,
  type Resolution,
  type SettleArgs,
  type SettleNoteCode,
  type VendorFacts,
} from '../../domain/resolution.js';
import { NO_VENDOR_FACTS, fetchVendorFacts } from '../../settlement/resolution.js';
import type { ResolutionSnapshot } from '../../settlement/ports.js';
import type { Trx } from '../commerce-runner.js';
import { applicantOfOrder, lockOrder, lockApplicant } from '../locks.js';
import { definerRowLocks } from '../row-locks.js';
import type { ObligationWriter } from '../obligation-store.js';
import { settleEffectsIn, type ReleaseCredits } from '../settlement/settle-effects.js';
import { scheduleExpiryOfAvailableHeadsIn } from '../settlement-store.js';

export interface SettlementResolveInput {
  readonly obligationId: string;
  readonly adminId: string;
  readonly challengeSha256: string;
  readonly action: 'CLAIM' | 'ABORT_CLAIM' | 'SETTLE';
  readonly resolution: string | null;
  readonly externalRef: string | null;
  readonly noteCode: string;
  readonly ticketRef: string | null;
  readonly payeeVerifiedSameAsPayer: boolean;
}

type SettlementRefused =
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'REFUSED'; readonly refusal: string; readonly stale: boolean };

export type SettlementResolveOutcome =
  | {
      readonly kind: 'DONE';
      readonly action: 'CLAIM' | 'ABORT_CLAIM' | 'SETTLE';
      readonly creditsReleased: boolean;
    }
  | SettlementRefused;

export interface SettlementRetryInput {
  readonly obligationId: string;
  readonly adminId: string;
  readonly challengeSha256: string;
  readonly ticketRef: string;
}

export type SettlementRetryOutcome = { readonly kind: 'DONE' } | SettlementRefused;

/** The refusals of `commerce.api_resolve_obligation` (SQLSTATE 55000, 22023, 42501 for the awaiting-approval gate): the database's copy of the rules, as a closed set of codes. */
const DB_REFUSALS = new Set([
  'STALE_SNAPSHOT',
  'NOT_CLAIMED',
  'ALREADY_RESOLVED',
  'ALREADY_CLAIMED',
  'NOT_MANUAL_PAYOUT_REQUIRED',
  'NOTE_CODE_MISMATCH',
  'EXTERNAL_REF_PREFIX_MISMATCH',
  'RESOLUTION_REQUIRES_NO_ORDER',
  'RESOLUTION_REQUIRES_ORDER',
  'RESOLUTION_KIND_MISMATCH',
  'PAYEE_NOT_VERIFIED',
  'RESOLUTION_ARGS_INVALID',
  'OBLIGATION_AWAITING_APPROVAL',
  'NOT_OPEN',
  'NOT_IN_BACKOFF',
]);

interface SnapshotRow {
  id: string;
  kind: string;
  status: string;
  order_id: string | null;
  payment_intent_id: string | null;
  ops_resolution: string | null;
  attempts: number;
  consecutive_failures: number;
  updated_at_text: string;
  applicant_id: string | null;
}

/** The vendor facts of one obligation's PaymentIntent, read BEFORE the admin transaction opens. */
export interface GatheredVendorFacts {
  readonly paymentIntentId: string | null;
  readonly disputes: VendorFacts['disputes'];
  readonly refunds: VendorFacts['refunds'];
}

export type VendorFactsGather =
  { readonly kind: 'FACTS'; readonly facts: GatheredVendorFacts } | { readonly kind: 'UNAVAILABLE' };

/**
 * `POST /admin/settlement-obligations/:obligationId/resolve` on the commerce side: the `ops:resolve-obligation` flow (ENG-T4 section 4.4) INSIDE the admin transaction, as
 * `ops_api_server` instead of `ops_admin`. Same order as the CLI (`ObligationResolver` + `KyselyResolutionStore`): the unlocked snapshot, the vendor facts WITHOUT any lock (a
 * vendor round trip under L0 would stall all commerce), the vendor-dependent rules, then L0 -> L1 -> L2 -> `commerce.api_resolve_obligation`, which proves the step-up in the
 * database, re-checks the deterministic rules, compares the snapshot under the obligation's row lock and writes the audit row and the state -> the SETTLE effects
 * (`settleEffectsIn`, shared with the CLI). The pure rules are the CLI's own (`domain/resolution.ts`): there is no second copy.
 *
 * The vendor read happens BEFORE the admin transaction opens (`gatherVendorFacts`, reviewer M-5): a Stripe latency spike must not hold a pooled connection and the consumed challenge idle
 * under the transaction's 5 s idle bound and answer 500 on a dispute day. What it read is a hint: `resolve` takes the snapshot under its own transaction, refuses a different PaymentIntent as
 * stale, and the compare-and-swap on that snapshot still guards the row. The process holds a READ-ONLY vendor port or none at all (H-2): with none, a CLAIM or a SETTLE is UNAVAILABLE.
 */
export class KyselySettlementAdmin {
  constructor(
    private readonly payments: PaymentReadPort | undefined,
    private readonly db: Database,
    private readonly writer: ObligationWriter,
    private readonly ids: IdGen,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  /**
   * The repaid FAILED order's reserved credits come back through `commerce.api_release_credits_after_settle` (the ops-api login may not call the app_core function), then the same
   * expiry timers as the CLI's way. The definer re-proves that THIS transaction settled the order's FULL_REFUND.
   */
  private readonly releaseCredits: ReleaseCredits = async (trx, { obligationId, orderId }) => {
    await sql`SELECT commerce.api_release_credits_after_settle(${obligationId}::uuid)`.execute(trx);
    await scheduleExpiryOfAvailableHeadsIn(trx, this.ids, orderId);
  };

  /** Phase 1: no transaction, no lock. ABORT_CLAIM reads no vendor fact. */
  async gatherVendorFacts(input: {
    readonly obligationId: string;
    readonly action: SettlementResolveInput['action'];
  }): Promise<VendorFactsGather> {
    if (input.action === 'ABORT_CLAIM')
      return { kind: 'FACTS', facts: { paymentIntentId: null, ...NO_VENDOR_FACTS } };
    if (this.payments === undefined) return { kind: 'UNAVAILABLE' };
    const row = await sql<{ payment_intent_id: string | null }>`
      SELECT payment_intent_id FROM commerce.settlement_obligation WHERE id = ${input.obligationId}::uuid`.execute(
      this.db,
    );
    const paymentIntentId = row.rows[0]?.payment_intent_id ?? null;
    try {
      return {
        kind: 'FACTS',
        facts: { paymentIntentId, ...(await fetchVendorFacts(this.payments, paymentIntentId)) },
      };
    } catch (error) {
      if (!(error instanceof PaymentProviderError)) throw error;
      this.log({
        event: 'SETTLEMENT_VENDOR_FACTS_UNAVAILABLE',
        severity: 'P2',
        obligationId: input.obligationId,
      });
      return { kind: 'UNAVAILABLE' };
    }
  }

  async resolve(
    tx: TxScope,
    input: SettlementResolveInput,
    gathered: GatheredVendorFacts,
  ): Promise<SettlementResolveOutcome> {
    const trx = toKysely(tx);
    const snap = await this.snapshot(trx, input.obligationId);
    if (snap === undefined) return { kind: 'NOT_FOUND' };
    const args = input.action === 'SETTLE' ? settleArgsOf(input) : undefined;
    // the facts were read for the PaymentIntent the obligation had BEFORE this transaction: a different one now is a stale read, never a fact about this obligation
    if (input.action !== 'ABORT_CLAIM' && gathered.paymentIntentId !== snap.paymentIntentId)
      return { kind: 'REFUSED', refusal: 'STALE_SNAPSHOT', stale: true };
    const facts: VendorFacts = { disputes: gathered.disputes, refunds: gathered.refunds };
    const refusal =
      input.action === 'CLAIM'
        ? evaluateClaim(snap, facts)
        : input.action === 'ABORT_CLAIM'
          ? evaluateAbort(snap)
          : args === undefined
            ? 'RESOLUTION_ARGS_INVALID'
            : evaluateSettle(snap, args, facts);
    if (refusal !== undefined) return { kind: 'REFUSED', refusal, stale: false };

    await sql.raw(L0_ACQUIRE_SQL).execute(trx);
    // L1 then L2, from an UNLOCKED read of the order's buyer; the read is repeated under the locks and a different answer is a stale snapshot
    let order: { status: string; pi: string | null; applicantId: string | null } | undefined;
    if (snap.orderId !== null) {
      const buyer = await applicantOfOrder(trx, snap.orderId);
      if (buyer !== undefined && buyer !== null) await lockApplicant(trx, buyer, definerRowLocks);
      if ((await lockOrder(trx, snap.orderId, definerRowLocks)) === undefined)
        return { kind: 'REFUSED', refusal: 'STALE_SNAPSHOT', stale: true };
      const o = await trx
        .selectFrom('commerce.order')
        .select(['status', 'provider_payment_intent_id', 'applicant_id'])
        .where('id', '=', snap.orderId)
        .executeTakeFirst();
      if (o === undefined || o.applicant_id !== snap.orderApplicantId || o.applicant_id !== (buyer ?? null))
        return { kind: 'REFUSED', refusal: 'STALE_SNAPSHOT', stale: true };
      order = { status: o.status, pi: o.provider_payment_intent_id, applicantId: o.applicant_id };
    }

    const refused = await this.refusalOf(trx, () =>
      sql`SELECT commerce.api_resolve_obligation(
          ${input.adminId}::uuid, ${input.challengeSha256}::bpchar, ${input.obligationId}::uuid, ${input.action},
          ${snap.updatedAtText}::timestamptz, ${snap.attempts}::integer,
          ${input.resolution}, ${input.externalRef}, ${input.noteCode}, ${input.ticketRef}, ${
            input.action === 'SETTLE' ? input.payeeVerifiedSameAsPayer : null
          })`.execute(trx),
    );
    if (refused !== undefined) return refused;

    if (input.action !== 'SETTLE' || args === undefined)
      return { kind: 'DONE', action: input.action, creditsReleased: false };
    const released = await settleEffectsIn(
      trx,
      { ids: this.ids, writer: this.writer, releaseCredits: this.releaseCredits },
      snap,
      order,
      args.resolution,
      (t) => this.enqueueFailedRefundMail(t, snap),
    );
    this.log({
      event: 'OBLIGATION_RESOLVED_BY_OPS',
      severity: 'P1',
      obligationId: snap.id,
      resolution: args.resolution,
      operator: input.adminId,
      creditsReleased: released,
    });
    return { kind: 'DONE', action: 'SETTLE', creditsReleased: released };
  }

  /**
   * `POST /admin/settlement-obligations/:obligationId/retry-now` (ENG-T8 P13): the definer proves the step-up, repeats the rule under the obligation's row lock and writes the audit row; then the timer is
   * pulled to now. The failure count stays, so a retry that fails again waits as long as it would have. No L0: obligation then timer, the order the driver's own re-arm takes. The settlement driver lives in
   * the core process and finds the due timer on its next tick (5 s at most).
   */
  async retryNow(tx: TxScope, input: SettlementRetryInput): Promise<SettlementRetryOutcome> {
    const trx = toKysely(tx);
    const snap = await this.snapshot(trx, input.obligationId);
    if (snap === undefined) return { kind: 'NOT_FOUND' };
    const refusal = evaluateRetryNow(snap);
    if (refusal !== undefined) return { kind: 'REFUSED', refusal, stale: false };
    const refused = await this.refusalOf(trx, () =>
      sql`SELECT commerce.api_retry_obligation_now(${input.adminId}::uuid, ${input.challengeSha256}::bpchar, ${input.obligationId}::uuid, ${input.ticketRef})`.execute(
        trx,
      ),
    );
    if (refused !== undefined) return refused;
    await this.writer.nudgeIn(trx, input.obligationId);
    return { kind: 'DONE' };
  }

  /** Runs a definer and turns its closed refusals into an outcome (the savepoint keeps the transaction usable); any other error is thrown. */
  private async refusalOf(trx: Trx, work: () => Promise<unknown>): Promise<SettlementRefused | undefined> {
    await sql`SAVEPOINT resolve_obligation`.execute(trx);
    try {
      await work();
      await sql`RELEASE SAVEPOINT resolve_obligation`.execute(trx);
      return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const code = pgErrorCode(error);
      const refused: SettlementRefused | undefined =
        code === 'P0002'
          ? { kind: 'NOT_FOUND' }
          : (code === '55000' || code === '22023' || code === '42501') && DB_REFUSALS.has(message)
            ? { kind: 'REFUSED', refusal: message, stale: message === 'STALE_SNAPSHOT' }
            : undefined;
      if (refused === undefined) throw error;
      await sql`ROLLBACK TO SAVEPOINT resolve_obligation`.execute(trx);
      return refused;
    }
  }

  /** The SEND_RECEIPT row `commerce.ops_enqueue_mail` writes for the `failed-refund` template (same key, kind and reason), through the obligation writer: the definer is `ops_admin`'s, and the ops-api login holds the INSERT itself. */
  private async enqueueFailedRefundMail(
    trx: Trx,
    snap: ResolutionSnapshot,
  ): Promise<{ readonly obligationId: string; readonly inserted: boolean }> {
    const r = await this.writer.enqueueIn(trx, {
      kind: 'SEND_RECEIPT',
      dedupeKey: `mail:failed-refund:${snap.id}`,
      orderId: snap.orderId,
      paymentIntentId: snap.paymentIntentId,
      reasonCode: 'FAILED_REFUND',
    });
    return { obligationId: r.id, inserted: r.inserted };
  }

  private async snapshot(trx: Trx, obligationId: string): Promise<ResolutionSnapshot | undefined> {
    const r = await sql<SnapshotRow>`
      SELECT s.id, s.kind, s.status, s.order_id, s.payment_intent_id, s.ops_resolution, s.attempts, s.consecutive_failures,
             s.updated_at::text AS updated_at_text, o.applicant_id
        FROM commerce.settlement_obligation s
        LEFT JOIN commerce."order" o ON o.id = s.order_id
       WHERE s.id = ${obligationId}::uuid`.execute(trx);
    const row = r.rows[0];
    if (row === undefined) return undefined;
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      orderId: row.order_id,
      paymentIntentId: row.payment_intent_id,
      opsResolution: row.ops_resolution,
      attempts: row.attempts,
      consecutiveFailures: row.consecutive_failures,
      updatedAtText: row.updated_at_text,
      orderApplicantId: row.applicant_id,
    };
  }
}

const settleArgsOf = (i: SettlementResolveInput): SettleArgs | undefined =>
  i.resolution === null || i.externalRef === null
    ? undefined
    : {
        resolution: i.resolution as Resolution,
        externalRef: i.externalRef,
        noteCode: i.noteCode as SettleNoteCode,
        ticketRef: i.ticketRef ?? undefined,
        payeeVerifiedSameAsPayer: i.payeeVerifiedSameAsPayer,
      };
