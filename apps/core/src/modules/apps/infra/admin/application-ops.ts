import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import { studentHandoverStarted } from '../../domain/handover.js';
import type { KyselyStage6Store } from '../kysely-stage6-store.js';
import { syncReadinessIn } from '../checklist-store.js';
import { reResolveIn, type ReResolveOutcome } from './re-resolve.js';
import {
  cancelTimersIn,
  lockApplicationForPackIn,
  markApplicationIneligibleIn,
} from '../kysely-apps-store.js';

export type AdminApplicationAction<T extends object = object> =
  | ({ readonly kind: 'DONE'; readonly fromStatus: string; readonly toStatus: string } & T)
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'WRONG_STATUS'; readonly status: string }
  | { readonly kind: 'REFUSED'; readonly code: string };

/**
 * The apps module's side of the M3 application actions (docs/08 Module 3 "Application Controls"), each INSIDE the admin transaction and each under the application's row lock
 * (L4, `lockApplicationForPackIn`, the first lock every writer of an application takes). The state machine stays here; the admin plane owns the route, the role and the audit row.
 */
export class KyselyApplicationOps {
  constructor(private readonly stage6: KyselyStage6Store) {}

  async exists(tx: TxScope, applicationId: string): Promise<boolean> {
    return (
      (await toKysely(tx)
        .selectFrom('apps.application')
        .select('id')
        .where('id', '=', applicationId)
        .executeTakeFirst()) !== undefined
    );
  }

  /** `OPS_REVIEW_REQ -> CANCELLED_INELIGIBLE`: the pipeline could not resolve the application and an operator confirms it cannot be served. Its pending timers are cancelled. */
  async closeIneligible(tx: TxScope, applicationId: string): Promise<AdminApplicationAction> {
    const trx = toKysely(tx);
    const lock = await lockApplicationForPackIn(trx, applicationId);
    if (lock === undefined) return { kind: 'NOT_FOUND' };
    if (lock.status !== 'OPS_REVIEW_REQ') return { kind: 'WRONG_STATUS', status: lock.status };
    await markApplicationIneligibleIn(trx, applicationId);
    await cancelTimersIn(trx, applicationId);
    return { kind: 'DONE', fromStatus: 'OPS_REVIEW_REQ', toStatus: 'CANCELLED_INELIGIBLE' };
  }

  /** Ops re-resolve of a stuck or parked application (`reResolveIn`: the same statement the `ops:re-resolve` CLI runs). */
  reResolve(tx: TxScope, applicationId: string): Promise<ReResolveOutcome> {
    return reResolveIn(tx, applicationId);
  }

  /**
   * The Stage 6 submission recorded by an operator. The platform never submits for a student who did not ask for it: the student must have started the guided hand-over (the
   * submission pack was generated, so `swap_locked_at` is set). Every other gate and the WORM attestation are the student route's own (`markSubmittedIn`).
   */
  async markSubmitted(
    tx: TxScope,
    input: { readonly applicationId: string; readonly externalApplicationRef: string | undefined },
  ): Promise<AdminApplicationAction<{ readonly remindersScheduled: boolean; readonly applicantId: string }>> {
    const trx = toKysely(tx);
    const lock = await lockApplicationForPackIn(trx, input.applicationId);
    if (lock === undefined) return { kind: 'NOT_FOUND' };
    if (lock.status !== 'READY_TO_SUBMIT' && lock.status !== 'COLLECTING_DOCS')
      return { kind: 'WRONG_STATUS', status: lock.status };
    if (!studentHandoverStarted(lock)) return { kind: 'REFUSED', code: 'STUDENT_HANDOVER_NOT_STARTED' };
    const out = await this.stage6.markSubmittedIn(
      trx,
      lock.applicantId,
      input.applicationId,
      { externalApplicationRef: input.externalApplicationRef, receiptDocumentId: undefined },
      { clientIp: null, userAgent: null },
    );
    switch (out.kind) {
      case 'SUBMITTED':
        return {
          kind: 'DONE',
          fromStatus: lock.status,
          toStatus: 'SUBMITTED',
          remindersScheduled: out.remindersScheduled,
          applicantId: lock.applicantId,
        };
      case 'NOT_FOUND':
        return { kind: 'NOT_FOUND' };
      case 'WRONG_STATUS':
        return { kind: 'WRONG_STATUS', status: out.status };
      case 'OPEN_SWAP_DELTA':
        return { kind: 'REFUSED', code: 'OPEN_SWAP_DELTA' };
      case 'CHECKLIST_OPEN':
        return { kind: 'REFUSED', code: 'CHECKLIST_OPEN' };
      case 'RECEIPT_NOT_FOUND':
        return { kind: 'REFUSED', code: 'RECEIPT_NOT_FOUND' };
    }
  }

  /** A human waives one item of an open application for a closed reason; the readiness of the application is recomputed in the same transaction. */
  async waiveItem(
    tx: TxScope,
    input: {
      readonly applicationId: string;
      readonly itemId: string;
      readonly adminId: string;
      readonly reason: string;
    },
  ): Promise<
    | { readonly kind: 'WAIVED'; readonly applicationStatus: string }
    | { readonly kind: 'NOT_FOUND' }
    | { readonly kind: 'REFUSED'; readonly code: 'ITEM_ALREADY_FINAL' | 'APPLICATION_NOT_OPEN' }
  > {
    const trx = toKysely(tx);
    const lock = await lockApplicationForPackIn(trx, input.applicationId);
    if (lock === undefined) return { kind: 'NOT_FOUND' };
    if (lock.status !== 'COLLECTING_DOCS' && lock.status !== 'READY_TO_SUBMIT')
      return { kind: 'REFUSED', code: 'APPLICATION_NOT_OPEN' };
    const item = await trx
      .selectFrom('apps.checklist_item')
      .select('status')
      .where('id', '=', input.itemId)
      .where('application_id', '=', input.applicationId)
      .forUpdate()
      .executeTakeFirst();
    if (item === undefined) return { kind: 'NOT_FOUND' };
    if (item.status === 'VALIDATED' || item.status === 'WAIVED')
      return { kind: 'REFUSED', code: 'ITEM_ALREADY_FINAL' };
    await trx
      .updateTable('apps.checklist_item')
      .set({
        status: 'WAIVED',
        waiver_reason: input.reason,
        waived_by_admin_id: input.adminId,
        waived_at: sql<Date>`now()`,
        updated_at: sql`now()`,
      })
      .where('id', '=', input.itemId)
      .execute();
    await syncReadinessIn(trx, input.applicationId);
    const now = await trx
      .selectFrom('apps.application')
      .select('status')
      .where('id', '=', input.applicationId)
      .executeTakeFirstOrThrow();
    return { kind: 'WAIVED', applicationStatus: now.status };
  }
}
