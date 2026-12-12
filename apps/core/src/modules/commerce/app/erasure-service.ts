import { ApiError, type AccountDeleteBlockedReason } from '@prometheus/contracts';
import type { TxScope } from '@prometheus/db';
import {
  SETTLEMENT_RETRY_AFTER_S,
  decideErasure,
  type ErasureBlockReason,
  type ErasureFacts,
  type ErasureOutcome,
} from '../domain/erasure.js';
import type { OrderStore } from './ports.js';

/** Persistence of U-2 for commerce (implemented by `KyselyErasureStore`). */
export interface ErasureStore {
  /**
   * D1. With `requirePending` only a request still paused by a D3a block (`first_deletion_requested_at` set) is
   * re-marked; `NOT_PENDING` when the user withdrew it, `GONE` when the applicant no longer exists.
   */
  markRequested(applicantId: string, requirePending: boolean): Promise<'MARKED' | 'GONE' | 'NOT_PENDING'>;
  deleteQuotes(applicantId: string): Promise<number>;
  /** `true` only when this call started the clock. */
  startDsrClock(applicantId: string): Promise<boolean>;
  facts(applicantId: string): Promise<ErasureFacts>;
  erase(applicantId: string, erase: (tx: TxScope) => Promise<boolean>): Promise<ErasureOutcome>;
}

export interface ErasureDeps {
  readonly store: ErasureStore;
  readonly orders: Pick<OrderStore, 'openOrderIds' | 'requestClose'>;
  readonly kick: (obligationIds: readonly string[]) => Promise<void>;
  readonly log: (event: Record<string, unknown>) => void;
  /** D2: how long the closes of the open orders are awaited (spec: 10 s). */
  readonly closeWaitMs: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const POLL_MS = 200;

/** The domain's refusal reasons and the wire contract's must stay the same set (compile-time, both directions). */
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const REASONS_MATCH_CONTRACT: Exact<ErasureBlockReason, AccountDeleteBlockedReason> = true;
void REASONS_MATCH_CONTRACT;

/** D2 wait for the closes of the open orders (ENG-T4 §4.4: <= 10 s). */
export const ACCOUNT_DELETE_CLOSE_WAIT_MS = 10_000;
/** COPY-U1 keys the client renders for a blocked deletion (no string lives in the backend). */
const NOTICE: Readonly<Partial<Record<ErasureBlockReason, string>>> = {
  MANUAL_REFUND_PENDING: 'account.delete.blocked_manual_refund',
  OPEN_PAYMENT_DISPUTE: 'account.delete.blocked_dispute',
};

/**
 * U-2 on the commerce side (ENG-T4 §4.4): `D1 -> quotes -> D2 -> D3a` BEFORE the destructive hooks of other modules, and
 * `D3b` (the authoritative, locked, atomic erasure) AFTER them. Identity owns the sequence; this class owns what is
 * commerce's: the erasure flag, the closes of open orders, the payment predicate, credits, redaction and the order
 * anonymisation. It never decides alone: every refusal is the pure `decideErasure` over facts read from the database.
 */
export class AccountErasureService {
  constructor(private readonly d: ErasureDeps) {}

  /** U-T4-1: `true` while a D3a block still holds (advisory, lock-free; D3b repeats the check under the locks). */
  async isBlocked(applicantId: string): Promise<boolean> {
    return decideErasure(await this.d.store.facts(applicantId)) !== undefined;
  }

  /** D1, quote cleanup (outside L0), D2, D3a. Throws a typed 409 when the account cannot be erased now. */
  async prepare(applicantId: string, options?: { readonly requirePending: boolean }): Promise<void> {
    const marked = await this.d.store.markRequested(applicantId, options?.requirePending === true);
    if (marked === 'GONE') throw new ApiError('UNAUTHENTICATED');
    if (marked === 'NOT_PENDING') throw new ApiError('STATE_CONFLICT', 'the deletion request was withdrawn');
    await this.d.store.deleteQuotes(applicantId);
    await this.closeOpenOrders(applicantId);
    const facts = await this.d.store.facts(applicantId);
    const reason = decideErasure(facts);
    if (reason !== undefined) await this.refuse(applicantId, reason, facts);
  }

  /** D3b. `erase` is identity's part (OTP purge + cascade), executed LAST inside the same transaction. */
  async finalize(applicantId: string, erase: (tx: TxScope) => Promise<boolean>): Promise<boolean> {
    const out = await this.d.store.erase(applicantId, erase);
    switch (out.kind) {
      case 'ERASED':
        return true;
      case 'APPLICANT_GONE':
        return false;
      case 'NOT_REQUESTED':
        // D-CLEAR withdrew the flag between D1 and D3b (the request sat for more than 10 minutes): start over
        throw new ApiError('STATE_CONFLICT', 'the deletion request expired; retry');
      case 'BLOCKED':
        return this.refuse(applicantId, out.reason, out.facts, out.orphanReservedHeadId);
    }
  }

  /**
   * D2: `CLOSE_ORDER('OPS')` for every open order, then wait (bounded) for them and for the obligations they spawn. A
   * refused deletion leaves the closes alive (M-p): the unpaid orders end up cancelled either way.
   */
  private async closeOpenOrders(applicantId: string): Promise<void> {
    const open = await this.d.orders.openOrderIds(applicantId);
    if (open.length === 0) return;
    const ids: string[] = [];
    for (const orderId of open) {
      const id = await this.d.orders.requestClose(orderId, 'OPS');
      if (id !== undefined) ids.push(id);
    }
    if (ids.length > 0) await this.d.kick(ids).catch(() => undefined);
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = Date.now() + this.d.closeWaitMs;
    for (;;) {
      const f = await this.d.store.facts(applicantId);
      // an awaiting-approval leg never clears by itself within the wait: the refusal follows at once
      if (f.refundAwaitingApproval || (!f.openOrder && !f.openObligation)) return;
      if (Date.now() >= deadline) return;
      await sleep(POLL_MS);
    }
  }

  /**
   * Every refusal is a typed 409. Side effects: the DSR clock (M-k) starts whenever a refund is owed, whatever reason
   * takes precedence, and pages P0 only when it newly starts (later refusals are info); a credit RESERVED with no
   * order or obligation behind it is a P1 (nothing self-heals it before T5). Alert/log names are UPPER_SNAKE.
   */
  private async refuse(
    applicantId: string,
    reason: ErasureBlockReason,
    facts: ErasureFacts,
    orphanReservedHeadId?: string,
  ): Promise<never> {
    const copyKey = NOTICE[reason];
    const clockStarted =
      (facts.manualRefundPending || facts.refundAwaitingApproval) &&
      (await this.d.store.startDsrClock(applicantId));
    if (clockStarted) {
      this.d.log({ event: 'ACCOUNT_DELETE_BLOCKED_MANUAL_REFUND', severity: 'P0', applicantId, reason });
    } else {
      this.d.log({ event: 'ACCOUNT_DELETE_REFUSED', severity: 'P3', applicantId, reason });
    }
    if (reason === 'OPEN_PAYMENT_DISPUTE') {
      this.d.log({ event: 'ACCOUNT_DELETE_BLOCKED_DISPUTE', severity: 'P1', applicantId });
    }
    if (orphanReservedHeadId !== undefined) {
      this.d.log({
        event: 'ACCOUNT_DELETE_ORPHAN_CREDIT_RESERVATION',
        severity: 'P1',
        applicantId,
        reservedHeadId: orphanReservedHeadId,
      });
    }
    throw new ApiError('ACCOUNT_DELETE_PAYMENT_IN_FLIGHT', reason, {
      blockedReason: reason,
      ...(copyKey === undefined ? {} : { noticeCopyKey: copyKey }),
      ...(reason === 'SETTLEMENT_IN_FLIGHT' ? { retryAfterSeconds: SETTLEMENT_RETRY_AFTER_S } : {}),
    });
  }
}
