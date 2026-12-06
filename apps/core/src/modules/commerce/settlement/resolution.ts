import { runTx, type Database } from '@prometheus/db';
import type { PaymentPort } from '@prometheus/infra-ports';
import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import {
  ABORT_NOTE_CODE,
  CLAIM_NOTE_CODE,
  OPERATOR_RE,
  TICKET_RE,
  customerRepaid,
  evaluateAbort,
  evaluateClaim,
  evaluateSettle,
  type ObligationSnapshot,
  type RefusalCode,
  type SettleArgs,
  type VendorFacts,
} from '../domain/resolution.js';
import type { Trx } from '../infra/commerce-runner.js';
import { lockOrder } from '../infra/locks.js';
import type { ObligationWriter } from '../infra/obligation-store.js';
import { releaseCreditsAfterRefundIn } from '../infra/settlement-store.js';

/**
 * `ops:resolve-obligation` (ENG-T4 §4.4, consult item 3): the audited two-step manual resolution of a
 * `MANUAL_PAYOUT_REQUIRED` obligation. Everything runs as `ops_admin` inside a COMMERCE transaction (L0 advisory
 * lock, never a mutex table):
 *
 *   1. unlocked snapshot read (DEFAULT tx)          2. Stripe listDisputes + listRefunds  (NO L0 held)
 *   3. COMMERCE tx: SET LOCAL ROLE ops_admin -> L0 -> L1 (helper) -> L2 -> L6 -> CAS on the snapshot -> audit row
 *      -> obligation -> credit release + mail through the two SECURITY DEFINER helpers -> COMMERCE_DRIVE timer.
 *
 * The CAS (`attempts`, `updated_at`, `status`, `ops_resolution` all unchanged since the snapshot) is what makes the
 * out-of-transaction Stripe read safe: anything that moved the obligation in between makes the command refuse with
 * `STALE_SNAPSHOT`, and the operator re-runs it.
 */
export type ResolutionOutcome =
  | {
      readonly ok: true;
      readonly action: 'CLAIM' | 'ABORT_CLAIM' | 'SETTLE';
      readonly creditsReleased: boolean;
    }
  | { readonly ok: false; readonly refusal: RefusalCode | 'NOT_FOUND' | 'STALE_SNAPSHOT' };

export interface ResolverDeps {
  /** A pool connected as the ops LOGIN role (`connectAsOps`). */
  readonly db: Database;
  readonly payments: PaymentPort;
  readonly writer: ObligationWriter;
  readonly ids: IdGen;
  readonly log: (event: Record<string, unknown>) => void;
}

const REFUSED = (refusal: RefusalCode | 'NOT_FOUND' | 'STALE_SNAPSHOT'): ResolutionOutcome => ({
  ok: false,
  refusal,
});

interface Snapshot extends ObligationSnapshot {
  readonly orderApplicantId: string | null;
}

export class ObligationResolver {
  constructor(private readonly d: ResolverDeps) {}

  claim(obligationId: string, operator: string): Promise<ResolutionOutcome> {
    return this.run(obligationId, operator, 'CLAIM', undefined);
  }

  abortClaim(obligationId: string, operator: string): Promise<ResolutionOutcome> {
    return this.run(obligationId, operator, 'ABORT_CLAIM', undefined);
  }

  settle(obligationId: string, operator: string, args: SettleArgs): Promise<ResolutionOutcome> {
    return this.run(obligationId, operator, 'SETTLE', args);
  }

  private async run(
    obligationId: string,
    operator: string,
    action: 'CLAIM' | 'ABORT_CLAIM' | 'SETTLE',
    args: SettleArgs | undefined,
  ): Promise<ResolutionOutcome> {
    if (!OPERATOR_RE.test(operator)) return REFUSED('OPERATOR_INVALID');
    if (args?.ticketRef !== undefined && !TICKET_RE.test(args.ticketRef))
      return REFUSED('TICKET_REF_INVALID');
    const snap = await this.snapshot(obligationId);
    if (snap === undefined) return REFUSED('NOT_FOUND');
    // Stripe BEFORE the transaction: a vendor round trip under L0 would stall all commerce (and the guard forbids it)
    const facts = action === 'ABORT_CLAIM' ? EMPTY_FACTS : await this.vendorFacts(snap.paymentIntentId);
    const refusal =
      action === 'CLAIM'
        ? evaluateClaim(snap, facts)
        : action === 'ABORT_CLAIM'
          ? evaluateAbort(snap)
          : args === undefined
            ? 'NOT_CLAIMED'
            : evaluateSettle(snap, args, facts);
    if (refusal !== undefined) return REFUSED(refusal);
    return runTx(this.d.db, 'COMMERCE', (trx) => this.commit(trx, snap, operator, action, args), {
      localRole: 'ops_admin',
    });
  }

  private async vendorFacts(pi: string | null): Promise<VendorFacts> {
    if (pi === null) return EMPTY_FACTS;
    const [disputes, refunds] = await Promise.all([
      this.d.payments.listDisputes(pi),
      this.d.payments.listRefunds(pi),
    ]);
    return { disputes, refunds };
  }

  private async snapshot(obligationId: string): Promise<Snapshot | undefined> {
    return runTx(
      this.d.db,
      'DEFAULT',
      async (trx) => {
        const r = await sql<{
          id: string;
          kind: string;
          status: string;
          order_id: string | null;
          payment_intent_id: string | null;
          ops_resolution: string | null;
          attempts: number;
          updated_at_text: string;
          applicant_id: string | null;
        }>`SELECT s.id, s.kind, s.status, s.order_id, s.payment_intent_id, s.ops_resolution, s.attempts,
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
      },
      { localRole: 'ops_admin' },
    );
  }

  /** Runs inside the COMMERCE transaction: L0 is held and the session role is ops_admin. */
  private async commit(
    trx: Trx,
    snap: Snapshot,
    operator: string,
    action: 'CLAIM' | 'ABORT_CLAIM' | 'SETTLE',
    args: SettleArgs | undefined,
  ): Promise<ResolutionOutcome> {
    // L1 through the helper (it refuses unless L0 is held), then L2, then L6: the lock hierarchy of §4.1
    const locked = await sql<{ applicant: string | null }>`
      SELECT commerce.ops_lock_applicant_for_obligation(${snap.id}::uuid) AS applicant`.execute(trx);
    const applicant = locked.rows[0]?.applicant ?? null;
    if (snap.orderId !== null) {
      await lockOrder(trx, snap.orderId);
      const o = await trx
        .selectFrom('commerce.order')
        .select(['status', 'provider_payment_intent_id', 'applicant_id'])
        .where('id', '=', snap.orderId)
        .executeTakeFirst();
      if (o === undefined || o.applicant_id !== applicant) return REFUSED('STALE_SNAPSHOT');
      return this.commitLocked(trx, snap, operator, action, args, {
        status: o.status,
        pi: o.provider_payment_intent_id,
        applicantId: o.applicant_id,
      });
    }
    return this.commitLocked(trx, snap, operator, action, args, undefined);
  }

  private async commitLocked(
    trx: Trx,
    snap: Snapshot,
    operator: string,
    action: 'CLAIM' | 'ABORT_CLAIM' | 'SETTLE',
    args: SettleArgs | undefined,
    order:
      | { readonly status: string; readonly pi: string | null; readonly applicantId: string | null }
      | undefined,
  ): Promise<ResolutionOutcome> {
    const cas = await sql<{ id: string }>`
      SELECT id FROM commerce.settlement_obligation
       WHERE id = ${snap.id}::uuid AND attempts = ${snap.attempts} AND status = ${snap.status}
         AND ops_resolution IS NOT DISTINCT FROM ${snap.opsResolution}
         AND updated_at = ${snap.updatedAtText}::timestamptz
         FOR UPDATE`.execute(trx);
    if (cas.rows[0] === undefined) return REFUSED('STALE_SNAPSHOT');

    const noteCode =
      action === 'CLAIM'
        ? CLAIM_NOTE_CODE
        : action === 'ABORT_CLAIM'
          ? ABORT_NOTE_CODE
          : (args?.noteCode ?? '');
    await sql`
      INSERT INTO commerce.settlement_resolution_audit
        (obligation_id, action, operator_id, resolution, external_ref, note_code, ticket_ref, payee_verified_same_as_payer)
      VALUES (${snap.id}::uuid, ${action}, ${operator},
              ${action === 'SETTLE' ? (args?.resolution ?? null) : null},
              ${action === 'SETTLE' ? (args?.externalRef ?? null) : null},
              ${noteCode}, ${action === 'SETTLE' ? (args?.ticketRef ?? null) : null},
              ${action === 'SETTLE' ? (args?.payeeVerifiedSameAsPayer ?? false) : false})`.execute(trx);

    if (action === 'CLAIM') {
      await sql`UPDATE commerce.settlement_obligation
                   SET ops_resolution = 'CLAIM_IN_PROGRESS', updated_at = now() WHERE id = ${snap.id}::uuid`.execute(
        trx,
      );
      return { ok: true, action, creditsReleased: false };
    }
    if (action === 'ABORT_CLAIM' || args === undefined) {
      await sql`UPDATE commerce.settlement_obligation
                   SET ops_resolution = NULL, updated_at = now() WHERE id = ${snap.id}::uuid`.execute(trx);
      return { ok: true, action: 'ABORT_CLAIM', creditsReleased: false };
    }

    // SETTLE: SUCCEEDED first (R-3 order), then the credit release only for a repaid FAILED order on that PaymentIntent
    await sql`UPDATE commerce.settlement_obligation
                 SET status = 'SUCCEEDED', ops_resolution = ${args.resolution}, consecutive_failures = 0,
                     last_error = NULL, updated_at = now()
               WHERE id = ${snap.id}::uuid`.execute(trx);
    await sql`UPDATE apps.due_timer SET fired_at = now()
               WHERE dedupe_key = ${`drive:${snap.id}`} AND fired_at IS NULL`.execute(trx);
    const release =
      snap.kind === 'FULL_REFUND' &&
      snap.orderId !== null &&
      order?.status === 'FAILED' &&
      order.pi === snap.paymentIntentId &&
      customerRepaid(args.resolution);
    if (release && snap.orderId !== null) {
      await releaseCreditsAfterRefundIn(trx, this.d.ids, snap.orderId);
      if (order?.applicantId !== null && order?.applicantId !== undefined) {
        const mail = await sql<{ obligation_id: string; inserted: boolean }>`
          SELECT obligation_id, inserted FROM commerce.ops_enqueue_mail(${snap.id}::uuid, 'failed-refund')`.execute(
          trx,
        );
        const row = mail.rows[0];
        if (row?.inserted === true) await this.d.writer.armIn(trx, row.obligation_id, 0);
      }
    }
    this.d.log({
      event: 'OBLIGATION_RESOLVED_BY_OPS',
      severity: 'P1',
      obligationId: snap.id,
      resolution: args.resolution,
      operator,
      creditsReleased: release,
    });
    return { ok: true, action: 'SETTLE', creditsReleased: release };
  }
}

const EMPTY_FACTS: VendorFacts = { disputes: [], refunds: [] };
