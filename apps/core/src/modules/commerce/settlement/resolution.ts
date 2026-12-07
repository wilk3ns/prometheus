import type { Database } from '@prometheus/db';
import type { PaymentPort } from '@prometheus/infra-ports';
import type { IdGen } from '@prometheus/kernel';
import {
  OPERATOR_RE,
  TICKET_RE,
  evaluateAbort,
  evaluateClaim,
  evaluateSettle,
  type RefusalCode,
  type SettleArgs,
  type VendorFacts,
} from '../domain/resolution.js';
import type { ObligationWriter } from '../infra/obligation-store.js';
import { KyselyResolutionStore } from '../infra/settlement/kysely-resolution-store.js';
import type { ResolutionAction, ResolutionOutcome, ResolutionStore } from './ports.js';

export type { ResolutionOutcome } from './ports.js';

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
 * `STALE_SNAPSHOT`, and the operator re-runs it. Steps 1 and 3 are the `ResolutionStore` adapter; this class decides.
 */
export interface ResolverDeps {
  /** A pool connected as the ops LOGIN role (`connectAsOps`). */
  readonly db: Database;
  readonly payments: PaymentPort;
  readonly writer: ObligationWriter;
  readonly ids: IdGen;
  readonly log: (event: Record<string, unknown>) => void;
  /** Injectable persistence; the default is the Kysely adapter over `db`. */
  readonly store?: ResolutionStore;
}

const REFUSED = (refusal: RefusalCode | 'NOT_FOUND' | 'STALE_SNAPSHOT'): ResolutionOutcome => ({
  ok: false,
  refusal,
});

export class ObligationResolver {
  private readonly store: ResolutionStore;

  constructor(private readonly d: ResolverDeps) {
    this.store = d.store ?? new KyselyResolutionStore(d.db, d.writer, d.ids, d.log);
  }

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
    action: ResolutionAction,
    args: SettleArgs | undefined,
  ): Promise<ResolutionOutcome> {
    if (!OPERATOR_RE.test(operator)) return REFUSED('OPERATOR_INVALID');
    if (args?.ticketRef !== undefined && !TICKET_RE.test(args.ticketRef))
      return REFUSED('TICKET_REF_INVALID');
    const snap = await this.store.snapshot(obligationId);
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
    return this.store.resolveAsOps(snap, operator, action, args);
  }

  private async vendorFacts(pi: string | null): Promise<VendorFacts> {
    if (pi === null) return EMPTY_FACTS;
    const [disputes, refunds] = await Promise.all([
      this.d.payments.listDisputes(pi),
      this.d.payments.listRefunds(pi),
    ]);
    return { disputes, refunds };
  }
}

const EMPTY_FACTS: VendorFacts = { disputes: [], refunds: [] };
