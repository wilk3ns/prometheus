import { WIKI_APPLY_ERROR_DETAIL, WebAuthnAssertion, type WikiRequestKind } from '@prometheus/contracts';
import type { WebAuthnVerifierPort } from '@prometheus/infra-ports';
import type { CrawlerPolicyEnv } from '@prometheus/kernel';
import type { SliceCardCache } from '../curator/materializer.js';
import {
  applyAllowlistUpsert,
  applyCrawlRunTrigger,
  applyCrawlTargetUpsert,
  applySeasonalBuild,
} from './apply/crawler-controls.js';
import { applyPaidFlagReaudit } from './apply/paid-flag-reaudit.js';
import type { ApplyContext, ApplyResult } from './apply/result.js';
import {
  applyDisplayNames,
  applyHumanEdit,
  applyQuarantineUrgent,
  applySchemaDecision,
  applyUnquarantine,
} from './apply/wiki-edits.js';
import type { CuratorOutcome, InboxRequestRow, InboxStore, InboxTx } from './ports.js';
import { actionOfKind, verifyRequest, type RequestVerdict } from './request-verifier.js';

/**
 * The curator's inbox processor (architect C1 section 5.2, TC-19 F-15 step 3, ADR-020). ONE `wiki_writer` transaction per request, in `ix_wcr_inbox` order
 * (urgent quarantines first, then oldest): lock the request, re-verify the proof from the database's own evidence, apply, record the receipt and EXACTLY ONE
 * immutable outcome row. `wiki_writer` holds only SELECT on the inbox table (it cannot mark a request done), so "handled" is the outcome row's primary key and
 * concurrent replicas are serialised by an advisory lock on the request id; the primary key is the backstop (a second outcome row rolls the whole transaction back,
 * writes included).
 *
 * A rejected request writes ONLY its outcome row: the P1 ticket for a failed proof is raised from that row by the ops-api's rejection watch (the curator has no
 * `raise_ticket` grant), through the alert throttle.
 */
export const INBOX_PAGE = 50;
export const INBOX_POLL_MS = 5_000;

const APPLY: Record<WikiRequestKind, (c: ApplyContext) => Promise<ApplyResult>> = {
  HUMAN_EDIT: applyHumanEdit,
  UNQUARANTINE: applyUnquarantine,
  QUARANTINE_URGENT: applyQuarantineUrgent,
  SCHEMA_DECISION: applySchemaDecision,
  DISPLAY_NAMES_EDIT: applyDisplayNames,
  ALLOWLIST_UPSERT: applyAllowlistUpsert,
  CRAWL_TARGET_UPSERT: applyCrawlTargetUpsert,
  CRAWL_RUN_TRIGGER: applyCrawlRunTrigger,
  SEASONAL_BUILD_TRIGGER: applySeasonalBuild,
  PAID_FLAG_REAUDIT: applyPaidFlagReaudit,
};

export interface InboxProcessorDeps {
  readonly store: InboxStore;
  readonly verifier: WebAuthnVerifierPort;
  /** `ops.<publicBaseDomain>` and `https://ops.<publicBaseDomain>`. */
  readonly rpId: string;
  readonly origin: string;
  readonly policy: CrawlerPolicyEnv;
  readonly cards: Pick<SliceCardCache, 'publish'>;
  readonly now: () => Date;
  readonly log: (event: Record<string, unknown>) => void;
}

export type ProcessResult = CuratorOutcome | 'SKIPPED';

export interface InboxTickReport {
  readonly seen: number;
  readonly outcomes: Readonly<Record<string, number>>;
  readonly failed: number;
}

interface Decision {
  readonly outcome: CuratorOutcome;
  readonly detail: string | null;
  readonly applied?: Extract<ApplyResult, { kind: 'APPLIED' }>;
  /** The role the proof was verified for: what the receipt records. */
  readonly adminRole?: string;
}

/** A request that threw is left alone for this long (its transaction rolled back; it is not marked handled) so one poison row cannot flood the log. */
export const FAILED_REQUEST_COOLDOWN_MS = 60_000;

/**
 * A request that has thrown this many times in a row is CLOSED: `REJECTED_INVALID` / `APPLY_ERROR`, in a fresh transaction, so every request ends with exactly one
 * outcome and a poison row cannot sit in the first page of the inbox forever. (The count lives in this process: a restart starts it again.)
 *
 * A closure is never silent: the outcome row is the signal, and the ops-api's rejection watch raises a P1 from it (the curator holds no ticket grant). A
 * `QUARANTINE_URGENT` (the CB-04 refund-signal quarantine is a safety action) is NEVER closed: it keeps retrying every cooldown, logs a P0 each time, and the
 * watch pages a P0 for any urgent quarantine still pending after `URGENT_QUARANTINE_STUCK_AFTER_MINUTES`, a signal that does not depend on this process's counter.
 */
export const APPLY_FAILURES_BEFORE_CLOSE = 5;
export const APPLY_ERROR_DETAIL = WIKI_APPLY_ERROR_DETAIL;
const NEVER_CLOSED_KIND: WikiRequestKind = 'QUARANTINE_URGENT';

export class InboxProcessor {
  private readonly failures = new Map<string, { count: number; at: number }>();

  constructor(private readonly d: InboxProcessorDeps) {}

  /** One pass over the oldest pending requests. A request that throws is rolled back and retried next tick; the others are not held up behind it. */
  async tick(limit: number = INBOX_PAGE): Promise<InboxTickReport> {
    const outcomes: Record<string, number> = {};
    let failed = 0;
    const ids = await this.d.store.pendingIds(limit);
    for (const id of ids) {
      const last = this.failures.get(id);
      if (last !== undefined && this.d.now().getTime() - last.at < FAILED_REQUEST_COOLDOWN_MS) continue;
      try {
        const result = await this.processOne(id);
        this.failures.delete(id);
        outcomes[result] = (outcomes[result] ?? 0) + 1;
      } catch (error) {
        failed += 1;
        const count = (last?.count ?? 0) + 1;
        this.failures.set(id, { count, at: this.d.now().getTime() });
        this.d.log({
          event: 'WIKI_REQUEST_PROCESS_FAILED',
          severity: 'P1',
          request_id: id,
          attempt: count,
          error: error instanceof Error ? error.name : 'unknown',
        });
        if (count >= APPLY_FAILURES_BEFORE_CLOSE) await this.closeAsFailed(id);
      }
    }
    return { seen: ids.length, outcomes, failed };
  }

  async processOne(requestId: string): Promise<ProcessResult> {
    let cards: Extract<ApplyResult, { kind: 'APPLIED' }>['cards'];
    const result = await this.d.store.transaction(async (tx) => {
      if (!(await tx.tryLock(requestId))) return 'SKIPPED' as const;
      if (await tx.hasOutcome(requestId)) return 'SKIPPED' as const;
      const row = await tx.load(requestId);
      if (row === undefined) return 'SKIPPED' as const;
      const decision = await this.decide(tx, row);
      let receiptId: string | null = null;
      if (decision.applied !== undefined && decision.adminRole !== undefined) {
        receiptId = await this.receipt(tx, row, decision.applied, decision.adminRole);
      }
      const revision = decision.applied?.revision;
      await tx.writeOutcome({
        requestId,
        outcome: decision.outcome,
        detailCode: decision.detail,
        nodeRevisionId:
          revision === undefined
            ? null
            : ((await tx.revisionId(revision.layer, revision.nodeKey, revision.version)) ?? null),
        receiptId,
      });
      cards = decision.applied?.cards;
      return decision.outcome;
    });
    // Valkey is a cache of Postgres: it is written after the commit, and a failure here never un-applies the request
    if (cards !== undefined) {
      try {
        await this.d.cards.publish(cards);
      } catch (error) {
        this.d.log({
          event: 'WIKI_CARD_PUBLISH_FAILED',
          severity: 'P2',
          request_id: requestId,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    return result;
  }

  /** Writes the closing outcome of a request that cannot be applied; a failure here leaves it pending for the next pass. */
  private async closeAsFailed(requestId: string): Promise<void> {
    try {
      const closed = await this.d.store.transaction(async (tx) => {
        if (!(await tx.tryLock(requestId)) || (await tx.hasOutcome(requestId))) return false;
        if ((await tx.load(requestId))?.kind === NEVER_CLOSED_KIND) {
          this.d.log({ event: 'WIKI_URGENT_QUARANTINE_UNAPPLIED', severity: 'P0', request_id: requestId });
          return false;
        }
        await tx.writeOutcome({
          requestId,
          outcome: 'REJECTED_INVALID',
          detailCode: APPLY_ERROR_DETAIL,
          nodeRevisionId: null,
          receiptId: null,
        });
        return true;
      });
      if (closed) this.failures.delete(requestId);
    } catch (error) {
      this.d.log({
        event: 'WIKI_REQUEST_CLOSE_FAILED',
        severity: 'P1',
        request_id: requestId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  private async decide(tx: InboxTx, row: InboxRequestRow): Promise<Decision> {
    const now = this.d.now();
    const context = (admin: ApplyContext['admin']): ApplyContext => ({
      tx,
      row,
      admin,
      now,
      policy: this.d.policy,
      log: this.d.log,
    });
    // the CB-04 breaker's own urgent quarantine carries no proof (the row's CHECKs bind `source` to it); everything else is re-verified from scratch
    if (row.source === 'CB04_BREAKER') return this.settle(await APPLY[row.kind](context(null)));
    const verdict = await this.verify(tx, row, now);
    if (!verdict.ok) return { outcome: verdict.outcome, detail: verdict.detail };
    return this.settle(
      await APPLY[row.kind](context({ id: verdict.adminId, role: verdict.role })),
      verdict.role,
    );
  }

  private settle(result: ApplyResult, adminRole?: string): Decision {
    if (result.kind === 'APPLIED')
      return {
        outcome: 'APPLIED',
        detail: null,
        applied: result,
        ...(adminRole === undefined ? {} : { adminRole }),
      };
    if (result.kind === 'NOOP_ALREADY') return { outcome: 'NOOP_ALREADY', detail: null };
    return { outcome: result.kind, detail: result.detail };
  }

  private async verify(tx: InboxTx, row: InboxRequestRow, now: Date): Promise<RequestVerdict> {
    const rejection = (detail: string): RequestVerdict => ({
      ok: false,
      outcome: 'REJECTED_STEP_UP',
      detail,
      raiseTicket: true,
    });
    const assertion = WebAuthnAssertion.safeParse(row.assertionJson);
    if (
      !assertion.success ||
      row.requestedByAdminId === null ||
      row.challengeSha256 === null ||
      row.assertedSignCount === null
    )
      return rejection('ASSERTION_MALFORMED');
    const action = actionOfKind(row.kind) ?? row.kind;
    return verifyRequest(
      {
        id: row.id,
        kind: row.kind,
        payload: row.payload,
        payloadSha256: row.payloadSha256,
        requestedByAdminId: row.requestedByAdminId,
        challengeSha256: row.challengeSha256,
        assertion: assertion.data,
        assertedSignCount: row.assertedSignCount,
        createdAt: row.createdAt,
      },
      await tx.evidence(row, action),
      { verifier: this.d.verifier, rpId: this.d.rpId, origin: this.d.origin, now },
    );
  }

  private receipt(
    tx: InboxTx,
    row: InboxRequestRow,
    applied: Extract<ApplyResult, { kind: 'APPLIED' }>,
    adminRole: string,
  ): Promise<string> {
    const { requestedByAdminId, challengeSha256, credentialId, assertedSignCount } = row;
    if (
      requestedByAdminId === null ||
      challengeSha256 === null ||
      credentialId === null ||
      assertedSignCount === null
    )
      throw new Error('a backoffice request without its proof reached the receipt');
    return tx.writeReceipt({
      ...applied.receipt,
      requestId: row.id,
      adminId: requestedByAdminId,
      adminRole,
      reason: row.reason,
      challengeSha256,
      credentialId,
      assertedSignCount,
      payloadSha256: row.payloadSha256,
    });
  }
}
