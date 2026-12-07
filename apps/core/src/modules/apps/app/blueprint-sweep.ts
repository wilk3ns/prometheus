import type { BlueprintLiveness, BlueprintResolutionPort, BlueprintWorkflowState } from './blueprint-port.js';
import type { OpsReviewMove } from './blueprint-ports.js';

/**
 * WF-21 sweep over applications still `PAID_RESOLVING_REQ` (TECH_CONSULT-10 M-3, TECH_CONSULT-12 HIGH-1 / MEDIUM-4). Two
 * windows over `created_at`, both walked by keyset (never "the oldest N", which starves everything behind a stuck head):
 *
 *   restart window   [now - deadAfter, now - 2 min)  no workflow row -> WF-02 never started (the post-commit start failed, or the
 *                    process died between the commit and the start): start it. The id `blueprint:{application}:{attempt}` is
 *                    deterministic, so starting again is safe.
 *   dead window      (-inf, now - deadAfter)         still resolving after the stall deadline + 10 min. The age of the APPLICATION
 *                    is not the age of its RUN: a run the restart sweep started at +30 min is alive until +60, so liveness is asked of
 *                    the engine (TECH_CONSULT-13 MEDIUM-A) and only a dead run escalates: no run at all, a run that ended (ERROR,
 *                    CANCELLED, MAX_RECOVERY_ATTEMPTS_EXCEEDED, SUCCESS - and the application still resolving), or a pending run
 *                    older than `deadAfter`. The CAS `OPS_REVIEW_REQ`, ONE P1 `BLUEPRINT_WORKFLOW_DEAD`, and the order's
 *                    consolidated notice (armed BEFORE the CAS, idempotent by its dedupe key, so a failed arm leaves the
 *                    application in the window for the next tick instead of losing the notice). Never an automatic `attempt + 1`:
 *                    re-running a failed compile is an Ops decision (T7 `ops:re-resolve`). A run that crashed long ago and resumes
 *                    after the escalation may raise a second P1 (accepted, TECH_CONSULT-13).
 */
export const BLUEPRINT_RESTART_AFTER_MS = 120_000;
/** Dead after `stallAfterMs` (30 min by default) plus this grace. */
export const BLUEPRINT_DEAD_GRACE_MS = 600_000;
export const BLUEPRINT_SWEEP_PAGE = 200;
/** Applications examined per window per tick. */
export const BLUEPRINT_SWEEP_CAP = 1000;

const ENDED_STATUSES: ReadonlySet<string> = new Set([
  'ERROR',
  'CANCELLED',
  'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
  'SUCCESS',
]);

/** The pure liveness verdict of the dead window. */
export function isRunDead(state: BlueprintWorkflowState | null, now: Date, deadAfterMs: number): boolean {
  if (state === null) return true;
  if (ENDED_STATUSES.has(state.status)) return true;
  return state.createdAt.getTime() < now.getTime() - deadAfterMs;
}

export interface ResolvingRow {
  readonly id: string;
  readonly orderId: string;
}

export interface ResolvingWindow {
  /** Inclusive lower bound of `created_at`; `null` = unbounded. */
  readonly from: Date | null;
  /** Exclusive upper bound of `created_at`. */
  readonly to: Date;
}

export interface StaleResolvingStore {
  /** `PAID_RESOLVING_REQ` applications of `window`, ascending by id, strictly after `after` (keyset). */
  resolvingWindow(
    window: ResolvingWindow,
    after: string | null,
    limit: number,
  ): Promise<readonly ResolvingRow[]>;
  markOpsReview(applicationId: string): Promise<OpsReviewMove>;
  scheduleConsolidatedNotice(orderId: string, runAt: Date): Promise<void>;
}

export interface BlueprintSweepOutcome {
  readonly examined: number;
  readonly restarted: number;
  /** Dead workflows moved to `OPS_REVIEW_REQ`. */
  readonly escalated: number;
  readonly failed: number;
}

export interface BlueprintSweepOptions {
  readonly restartAfterMs?: number;
  /** Age after which a still-resolving application is dead: `tuning.stallAfterMs + BLUEPRINT_DEAD_GRACE_MS`. */
  readonly deadAfterMs: number;
  readonly cap?: number;
  readonly page?: number;
}

export class BlueprintRestartSweep {
  private readonly restartAfterMs: number;
  private readonly cap: number;
  private readonly page: number;
  /** Where the next restart-window scan resumes: applications with a live workflow stay in the window, so a fixed head would starve the rest. */
  private restartCursor: string | null = null;
  /**
   * Same for the dead window (TC-14 L-5): a row whose run is still alive (or whose escalation failed) does NOT leave the window, so a
   * stateless scan from the head would revisit the same `cap` rows forever and never reach a dead run behind them.
   */
  private deadCursor: string | null = null;

  constructor(
    private readonly store: StaleResolvingStore,
    private readonly starter: BlueprintResolutionPort & BlueprintLiveness,
    private readonly now: () => Date,
    private readonly log: (event: Record<string, unknown>) => void,
    private readonly options: BlueprintSweepOptions,
  ) {
    this.restartAfterMs = options.restartAfterMs ?? BLUEPRINT_RESTART_AFTER_MS;
    this.cap = options.cap ?? BLUEPRINT_SWEEP_CAP;
    this.page = options.page ?? BLUEPRINT_SWEEP_PAGE;
  }

  async run(): Promise<BlueprintSweepOutcome> {
    const at = this.now();
    const deadBefore = new Date(at.getTime() - this.options.deadAfterMs);
    const restartTo = new Date(at.getTime() - this.restartAfterMs);
    const out = { examined: 0, restarted: 0, escalated: 0, failed: 0 };

    // dead first
    this.deadCursor = await this.scan({ from: null, to: deadBefore }, this.deadCursor, async (row) => {
      out.examined += 1;
      try {
        if (!isRunDead(await this.starter.workflowState(row.id), at, this.options.deadAfterMs)) return; // alive: its own stall deadline decides
        // armed first: a timer of an application that then settles on its own fires harmlessly (its notice is deduped by key),
        // whereas a CAS that committed before a failed arm would leave nothing to retry
        await this.store.scheduleConsolidatedNotice(row.orderId, at);
        const move = await this.store.markOpsReview(row.id);
        if (!move.moved) return; // settled between the read and the CAS: nothing to say
        this.log({
          event: 'BLUEPRINT_WORKFLOW_DEAD',
          severity: 'P1',
          applicationId: row.id,
          orderId: row.orderId,
        });
        out.escalated += 1;
      } catch (error) {
        out.failed += 1;
        this.failure('BLUEPRINT_ESCALATION_FAILED', row.id, error);
      }
    });

    const next = await this.scan({ from: deadBefore, to: restartTo }, this.restartCursor, async (row) => {
      out.examined += 1;
      try {
        if ((await this.starter.workflowState(row.id)) !== null) return;
        await this.starter.start(row.id);
        out.restarted += 1;
        this.log({ event: 'BLUEPRINT_RESTARTED_BY_SWEEP', severity: 'P2', applicationId: row.id });
      } catch (error) {
        out.failed += 1;
        this.failure('BLUEPRINT_RESTART_FAILED', row.id, error);
      }
    });
    this.restartCursor = next;
    return out;
  }

  /** Visits up to `cap` rows in pages; returns the cursor to resume from, or `null` when the window was exhausted. */
  private async scan(
    window: ResolvingWindow,
    from: string | null,
    visit: (row: ResolvingRow) => Promise<void>,
  ): Promise<string | null> {
    let cursor = from;
    let seen = 0;
    while (seen < this.cap) {
      const want = Math.min(this.page, this.cap - seen);
      const rows = await this.store.resolvingWindow(window, cursor, want);
      for (const row of rows) await visit(row);
      seen += rows.length;
      const last = rows.at(-1);
      if (last === undefined || rows.length < want) return null; // a short page: the window is exhausted
      cursor = last.id;
    }
    return cursor;
  }

  private failure(event: string, applicationId: string, error: unknown): void {
    this.log({
      event,
      severity: 'P1',
      applicationId,
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}
