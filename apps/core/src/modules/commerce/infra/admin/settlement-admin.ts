import { L0_ACQUIRE_SQL, pgErrorCode, toKysely, type TxScope } from '@prometheus/db';
import type { PaymentPort } from '@prometheus/infra-ports';
import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import {
  evaluateAbort,
  evaluateClaim,
  evaluateSettle,
  type Resolution,
  type SettleArgs,
  type SettleNoteCode,
} from '../../domain/resolution.js';
import { NO_VENDOR_FACTS, fetchVendorFacts } from '../../settlement/resolution.js';
import type { ResolutionSnapshot } from '../../settlement/ports.js';
import type { Trx } from '../commerce-runner.js';
import { applicantOfOrder, lockOrder, lockApplicant } from '../locks.js';
import type { ObligationWriter } from '../obligation-store.js';
import { settleEffectsIn } from '../settlement/settle-effects.js';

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

export type SettlementResolveOutcome =
  | {
      readonly kind: 'DONE';
      readonly action: 'CLAIM' | 'ABORT_CLAIM' | 'SETTLE';
      readonly creditsReleased: boolean;
    }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'REFUSED'; readonly refusal: string; readonly stale: boolean };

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
]);

interface SnapshotRow {
  id: string;
  kind: string;
  status: string;
  order_id: string | null;
  payment_intent_id: string | null;
  ops_resolution: string | null;
  attempts: number;
  updated_at_text: string;
  applicant_id: string | null;
}

/**
 * `POST /admin/settlement-obligations/:obligationId/resolve` on the commerce side: the `ops:resolve-obligation` flow (ENG-T4 section 4.4) INSIDE the admin transaction, as
 * `ops_api_server` instead of `ops_admin`. Same order as the CLI (`ObligationResolver` + `KyselyResolutionStore`): the unlocked snapshot, the vendor facts WITHOUT any lock (a
 * vendor round trip under L0 would stall all commerce), the vendor-dependent rules, then L0 -> L1 -> L2 -> `commerce.api_resolve_obligation`, which proves the step-up in the
 * database, re-checks the deterministic rules, compares the snapshot under the obligation's row lock and writes the audit row and the state -> the SETTLE effects
 * (`settleEffectsIn`, shared with the CLI). The pure rules are the CLI's own (`domain/resolution.ts`): there is no second copy.
 *
 * The vendor read happens inside the admin transaction (the step-up is already consumed in it, so an unauthenticated caller cannot reach the vendor) but BEFORE L0:
 * the transaction holds a connection and the challenge row for the length of two Stripe list calls, which the adapter bounds.
 */
export class KyselySettlementAdmin {
  constructor(
    private readonly payments: Pick<PaymentPort, 'listDisputes' | 'listRefunds'>,
    private readonly writer: ObligationWriter,
    private readonly ids: IdGen,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async resolve(tx: TxScope, input: SettlementResolveInput): Promise<SettlementResolveOutcome> {
    const trx = toKysely(tx);
    const snap = await this.snapshot(trx, input.obligationId);
    if (snap === undefined) return { kind: 'NOT_FOUND' };
    const args = input.action === 'SETTLE' ? settleArgsOf(input) : undefined;
    const facts =
      input.action === 'ABORT_CLAIM'
        ? NO_VENDOR_FACTS
        : await fetchVendorFacts(this.payments, snap.paymentIntentId);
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
      if (buyer !== undefined && buyer !== null) await lockApplicant(trx, buyer);
      if ((await lockOrder(trx, snap.orderId)) === undefined)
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

    await sql`SAVEPOINT resolve_obligation`.execute(trx);
    try {
      await sql`SELECT commerce.api_resolve_obligation(
          ${input.adminId}::uuid, ${input.challengeSha256}::bpchar, ${input.obligationId}::uuid, ${input.action},
          ${snap.updatedAtText}::timestamptz, ${snap.attempts}::integer,
          ${input.resolution}, ${input.externalRef}, ${input.noteCode}, ${input.ticketRef}, ${
            input.action === 'SETTLE' ? input.payeeVerifiedSameAsPayer : null
          })`.execute(trx);
      await sql`RELEASE SAVEPOINT resolve_obligation`.execute(trx);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const code = pgErrorCode(error);
      if (code === 'P0002') {
        await sql`ROLLBACK TO SAVEPOINT resolve_obligation`.execute(trx);
        return { kind: 'NOT_FOUND' };
      }
      if ((code === '55000' || code === '22023' || code === '42501') && DB_REFUSALS.has(message)) {
        await sql`ROLLBACK TO SAVEPOINT resolve_obligation`.execute(trx);
        return { kind: 'REFUSED', refusal: message, stale: message === 'STALE_SNAPSHOT' };
      }
      throw error;
    }

    if (input.action !== 'SETTLE' || args === undefined)
      return { kind: 'DONE', action: input.action, creditsReleased: false };
    const released = await settleEffectsIn(
      trx,
      { ids: this.ids, writer: this.writer },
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
      SELECT s.id, s.kind, s.status, s.order_id, s.payment_intent_id, s.ops_resolution, s.attempts,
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
