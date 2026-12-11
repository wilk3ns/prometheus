import type { CrawlReport, WikiLayer } from '@prometheus/contracts';
import type { CrawlResult } from '../crawler/crawl-runner.js';
import type { NodeTarget } from '../curator/pipeline.js';
import type { BaselineResult, BaselineTargetSpec, VerifyResult } from '../curator/workflows.js';
import type { CrawlTargetRow } from '../persistence/wiki-repository.js';

/**
 * The crawl-run executor (option-B memo sections 3.2 and 4 G8, COMM-ARCH-T6-OPTION-B). It drives the `wiki.crawl_run` rows the curator queued for an
 * authorised backoffice trigger: QUEUED -> RUNNING -> SUCCEEDED | FAILED | PAUSED. The kill switch `crawler.paused` is read before a run starts and again
 * before EVERY URL and every target; a paused run ends PAUSED (`CRAWLER_PAUSED`) with whatever it had counted. Concurrency is admitted in the database under
 * an advisory lock (at most 2 `CRAWL_TARGET` runs, at most 1 `SEASONAL_BUILD`), so replicas cannot both take the last slot. Before any LLM mode the spend gate
 * must be open. A model never picks what it writes: the node of a baseline or a verification is the one BOUND to the crawl target.
 */
export interface CrawlRunLimits {
  readonly maxConcurrentCrawlTarget: number;
  readonly maxConcurrentSeasonalBuild: number;
  readonly maxTargetsPerSeasonalBatch: number;
  readonly abandonedAfterMs: number;
}

export const CRAWL_RUN_LIMITS: CrawlRunLimits = {
  maxConcurrentCrawlTarget: 2,
  maxConcurrentSeasonalBuild: 1,
  maxTargetsPerSeasonalBatch: 100,
  /** A RUNNING run that has not moved for this long belongs to a dead process. */
  abandonedAfterMs: 30 * 60 * 1000,
};

export type RunMode = 'CRAWL_ONLY' | 'BASELINE_EXTRACT' | 'DEEP_VERIFY' | 'SEASONAL_BASELINE';
export type RunKind = 'CRAWL_TARGET' | 'SEASONAL_BUILD';

export interface CrawlRunRow {
  readonly id: string;
  readonly runKind: RunKind;
  readonly mode: RunMode;
  readonly targetKey: string | null;
  readonly countryIso2: string | null;
  readonly season: string | null;
}

export interface RunCounts {
  readonly fetched: number;
  readonly stored: number;
  readonly errors: number;
  readonly notFetched: number;
  readonly blockedProxy: number;
  readonly targetsProcessed: number;
  readonly targetsFailed: number;
  readonly costUsdMicros: number;
}
const NO_COUNTS: RunCounts = {
  fetched: 0,
  stored: 0,
  errors: 0,
  notFetched: 0,
  blockedProxy: 0,
  targetsProcessed: 0,
  targetsFailed: 0,
  costUsdMicros: 0,
};

export interface RunFinish {
  readonly status: 'SUCCEEDED' | 'FAILED' | 'PAUSED';
  readonly errorCode: string | null;
  readonly counts: RunCounts;
  readonly summary: Readonly<Record<string, unknown>>;
}

export interface CrawlRunStore {
  /** The oldest QUEUED runs. */
  queued(limit: number): Promise<CrawlRunRow[]>;
  /** `ops.system_feature_flag('crawler.paused')`. */
  crawlerPaused(): Promise<boolean>;
  /** QUEUED -> RUNNING when the kind's concurrency allows it (checked under an advisory lock); `false` = no slot, the run stays QUEUED. */
  tryStart(runId: string, kind: RunKind, maxConcurrent: number): Promise<boolean>;
  progress(runId: string, counts: RunCounts): Promise<void>;
  finish(runId: string, from: 'QUEUED' | 'RUNNING', done: RunFinish): Promise<void>;
  /** RUNNING runs whose last move is older than `olderThan` become FAILED / `RUN_ABANDONED`; returns how many. */
  abandonStale(olderThan: Date): Promise<number>;
  /** Active targets with a bound node for `season` (and `country` when given), by key; at most `limit`. */
  boundTargets(season: string, country: string | null, limit: number): Promise<CrawlTargetRow[]>;
  findTarget(targetKey: string): Promise<CrawlTargetRow | undefined>;
  /** The spend gate of the LLM modes (see `SpendGate`). */
  spendGate(): SpendGate;
}

/**
 * Preflight of every LLM mode. The breaker side is the actuator of the spend breaker (`scale_pause`, set by CB-06): `wiki_writer` cannot read
 * `econ.breaker_state`, and the flag IS the breaker's decision. The budget side refuses a node whose `econ.call_budget` of the same family is already spent.
 */
export interface SpendGate {
  scalePaused(): Promise<boolean>;
  /** The prefixes among `callKeyPrefixes` that have a budget row with nothing left. */
  exhausted(callKeyPrefixes: readonly string[]): Promise<string[]>;
}

export interface CrawlRunWork {
  crawl(target: CrawlTargetRow, shouldContinue: () => Promise<boolean>): Promise<CrawlResult>;
  baseline(season: string, batchId: string, specs: readonly BaselineTargetSpec[]): Promise<BaselineResult>;
  verify(target: NodeTarget): Promise<VerifyResult>;
}

export interface CrawlRunExecutorDeps {
  readonly store: CrawlRunStore;
  readonly work: CrawlRunWork;
  readonly now: () => Date;
  readonly log: (event: Record<string, unknown>) => void;
  readonly limits?: Partial<CrawlRunLimits>;
}

export interface ExecutorTickReport {
  readonly started: number;
  readonly paused: number;
  readonly waiting: number;
  readonly abandoned: number;
}

const add = (a: RunCounts, b: Partial<RunCounts>): RunCounts => ({
  fetched: a.fetched + (b.fetched ?? 0),
  stored: a.stored + (b.stored ?? 0),
  errors: a.errors + (b.errors ?? 0),
  notFetched: a.notFetched + (b.notFetched ?? 0),
  blockedProxy: a.blockedProxy + (b.blockedProxy ?? 0),
  targetsProcessed: a.targetsProcessed + (b.targetsProcessed ?? 0),
  targetsFailed: a.targetsFailed + (b.targetsFailed ?? 0),
  costUsdMicros: a.costUsdMicros + (b.costUsdMicros ?? 0),
});

export function countsOfReport(report: CrawlReport): Partial<RunCounts> {
  const tally = (status: string): number => report.outcomes.filter((o) => o.status === status).length;
  return {
    fetched: report.fetchedCount,
    stored: tally('SNAPSHOT_STORED'),
    errors: tally('SNAPSHOT_ERROR_RECORDED'),
    notFetched: tally('NOT_FETCHED'),
    blockedProxy: report.blockedProxyRequestsCount,
  };
}

/** Ends the run where it stands: the work reported a reason, never an exception. */
class RunEnd extends Error {
  override readonly name = 'RunEnd';
  constructor(
    readonly status: 'FAILED' | 'PAUSED',
    readonly code: string,
  ) {
    super(code);
  }
}

export class CrawlRunExecutor {
  private readonly limits: CrawlRunLimits;

  constructor(private readonly d: CrawlRunExecutorDeps) {
    this.limits = { ...CRAWL_RUN_LIMITS, ...d.limits };
  }

  /** Starts every queued run that may start and waits for them. A run that cannot start yet (no slot) stays QUEUED for the next tick. */
  async tick(): Promise<ExecutorTickReport> {
    const abandoned = await this.d.store.abandonStale(
      new Date(this.d.now().getTime() - this.limits.abandonedAfterMs),
    );
    const running: Promise<void>[] = [];
    let paused = 0;
    let waiting = 0;
    for (const run of await this.d.store.queued(50)) {
      if (await this.d.store.crawlerPaused()) {
        await this.d.store.finish(run.id, 'QUEUED', {
          status: 'PAUSED',
          errorCode: 'CRAWLER_PAUSED',
          counts: NO_COUNTS,
          summary: { stage: 'BEFORE_START' },
        });
        paused += 1;
        continue;
      }
      const max =
        run.runKind === 'SEASONAL_BUILD'
          ? this.limits.maxConcurrentSeasonalBuild
          : this.limits.maxConcurrentCrawlTarget;
      if (!(await this.d.store.tryStart(run.id, run.runKind, max))) {
        waiting += 1;
        continue;
      }
      running.push(this.execute(run));
    }
    await Promise.all(running);
    return { started: running.length, paused, waiting, abandoned };
  }

  private async execute(run: CrawlRunRow): Promise<void> {
    let counts = NO_COUNTS;
    let summary: Record<string, unknown> = {};
    const track = async (delta: Partial<RunCounts>): Promise<void> => {
      counts = add(counts, delta);
      await this.d.store.progress(run.id, counts);
    };
    try {
      summary =
        run.runKind === 'SEASONAL_BUILD' ? await this.seasonal(run, track) : await this.single(run, track);
      await this.d.store.finish(run.id, 'RUNNING', { status: 'SUCCEEDED', errorCode: null, counts, summary });
    } catch (error) {
      if (error instanceof RunEnd) {
        await this.d.store.finish(run.id, 'RUNNING', {
          status: error.status,
          errorCode: error.code,
          counts,
          summary: { ...summary, ended_at_target: counts.targetsProcessed },
        });
        return;
      }
      this.d.log({
        event: 'WIKI_CRAWL_RUN_FAILED',
        severity: 'P1',
        run_id: run.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
      await this.d.store.finish(run.id, 'RUNNING', {
        status: 'FAILED',
        errorCode: 'RUN_ERROR',
        counts,
        summary: { error: error instanceof Error ? error.name : 'unknown' },
      });
    }
  }

  private readonly keepGoing = async (): Promise<boolean> => !(await this.d.store.crawlerPaused());

  private async preflight(prefixes: readonly string[]): Promise<void> {
    const gate = this.d.store.spendGate();
    if (await gate.scalePaused()) throw new RunEnd('FAILED', 'SCALE_PAUSED');
    if ((await gate.exhausted(prefixes)).length > 0) throw new RunEnd('FAILED', 'BUDGET_EXHAUSTED');
  }

  private async crawlOne(
    target: CrawlTargetRow,
    track: (delta: Partial<RunCounts>) => Promise<void>,
  ): Promise<void> {
    const result = await this.d.work.crawl(target, this.keepGoing);
    await track(countsOfReport(result));
    if (result.halted) throw new RunEnd('PAUSED', 'CRAWLER_PAUSED');
  }

  private async single(
    run: CrawlRunRow,
    track: (delta: Partial<RunCounts>) => Promise<void>,
  ): Promise<Record<string, unknown>> {
    const target = run.targetKey === null ? undefined : await this.d.store.findTarget(run.targetKey);
    if (target === undefined || !target.active) throw new RunEnd('FAILED', 'TARGET_UNKNOWN');
    const llm = run.mode === 'BASELINE_EXTRACT' || run.mode === 'DEEP_VERIFY';
    const bound = this.bound(target);
    const season = run.season ?? target.season ?? null;
    if (llm) {
      if (bound === undefined) throw new RunEnd('FAILED', 'TARGET_UNBOUND');
      if (season === null) throw new RunEnd('FAILED', 'SEASON_REQUIRED');
      await this.preflight([
        run.mode === 'DEEP_VERIFY'
          ? `verify:${bound.layer}:${bound.nodeKey}:`
          : `baseline:${target.targetKey}:`,
      ]);
    }
    await this.crawlOne(target, track);
    await track({ targetsProcessed: 1 });
    if (!llm || bound === undefined || season === null) return { mode: run.mode };
    if (!(await this.keepGoing())) throw new RunEnd('PAUSED', 'CRAWLER_PAUSED');
    if (run.mode === 'BASELINE_EXTRACT') {
      const result = await this.d.work.baseline(season, run.id, [this.spec(target, bound)]);
      return {
        mode: run.mode,
        baseline: result.targets.map((t) => ({ target_key: t.targetKey, status: t.status })),
      };
    }
    const result = await this.d.work.verify({
      layer: bound.layer,
      nodeKey: bound.nodeKey,
      season,
      targetKey: target.targetKey,
      countryIso2: target.countryIso2,
    });
    await track({ costUsdMicros: Math.round(result.costUsd * 1_000_000) });
    return { mode: run.mode, status: result.status };
  }

  private async seasonal(
    run: CrawlRunRow,
    track: (delta: Partial<RunCounts>) => Promise<void>,
  ): Promise<Record<string, unknown>> {
    if (run.season === null) throw new RunEnd('FAILED', 'SEASON_REQUIRED');
    const cap = this.limits.maxTargetsPerSeasonalBatch;
    // one more than the batch, to know whether targets are left for the next build
    const rows = await this.d.store.boundTargets(run.season, run.countryIso2, cap + 1);
    const batch = rows.slice(0, cap);
    if (batch.length === 0) throw new RunEnd('FAILED', 'NO_BOUND_TARGETS');
    await this.preflight(batch.map((t) => `baseline:${t.targetKey}:`));
    const crawled: CrawlTargetRow[] = [];
    for (const target of batch) {
      if (!(await this.keepGoing())) throw new RunEnd('PAUSED', 'CRAWLER_PAUSED');
      try {
        await this.crawlOne(target, track);
        crawled.push(target);
        await track({ targetsProcessed: 1 });
      } catch (error) {
        if (error instanceof RunEnd) throw error;
        // one broken university never drops the season: isolate per target
        await track({ targetsFailed: 1 });
        this.d.log({
          event: 'WIKI_SEASONAL_TARGET_FAILED',
          severity: 'P2',
          target_key: target.targetKey,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    if (!(await this.keepGoing())) throw new RunEnd('PAUSED', 'CRAWLER_PAUSED');
    const specs = crawled.flatMap((t) => {
      const bound = this.bound(t);
      return bound === undefined ? [] : [this.spec(t, bound)];
    });
    const result = await this.d.work.baseline(run.season, run.id, specs);
    return {
      season: run.season,
      targets_in_batch: batch.length,
      targets_deferred: rows.length - batch.length,
      baseline: result.targets.map((t) => ({ target_key: t.targetKey, status: t.status })),
    };
  }

  private bound(target: CrawlTargetRow): { readonly layer: WikiLayer; readonly nodeKey: string } | undefined {
    if (target.boundLayer == null || target.boundNodeKey == null) return undefined;
    return { layer: target.boundLayer, nodeKey: target.boundNodeKey };
  }

  private spec(
    target: CrawlTargetRow,
    bound: { readonly layer: WikiLayer; readonly nodeKey: string },
  ): BaselineTargetSpec {
    return {
      targetKey: target.targetKey,
      layer: bound.layer,
      nodeKey: bound.nodeKey,
      countryIso2: target.countryIso2,
    };
  }
}
