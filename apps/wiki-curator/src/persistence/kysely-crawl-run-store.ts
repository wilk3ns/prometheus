import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type {
  CrawlRunRow,
  CrawlRunStore,
  RunCounts,
  RunFinish,
  RunKind,
  RunMode,
} from '../ops/crawl-run-executor.js';
import type { SpendGate } from '../ops/crawl-run-gate.js';
import type { CrawlTargetRow, WikiRepository } from './wiki-repository.js';

/** `wiki.crawl_run` over the `wiki_writer` connection (SELECT, INSERT, UPDATE; no DELETE). */
export class KyselyCrawlRunStore implements CrawlRunStore {
  constructor(
    private readonly db: Database,
    private readonly repo: Pick<WikiRepository, 'listBoundTargets' | 'findTargetByKey'>,
  ) {}

  async queued(limit: number): Promise<CrawlRunRow[]> {
    const r = await sql<{
      id: string;
      run_kind: RunKind;
      mode: RunMode;
      target_key: string | null;
      country_iso2: string | null;
      season: string | null;
    }>`SELECT id, run_kind, mode, target_key, country_iso2, season FROM wiki.crawl_run
        WHERE status = 'QUEUED' ORDER BY created_at, id LIMIT ${limit}`.execute(this.db);
    return r.rows.map((x) => ({
      id: x.id,
      runKind: x.run_kind,
      mode: x.mode,
      targetKey: x.target_key,
      countryIso2: x.country_iso2?.trim() ?? null,
      season: x.season,
    }));
  }

  /** Fail closed: a missing flag row stops the crawler. */
  async crawlerPaused(): Promise<boolean> {
    return this.flag('crawler.paused', true);
  }

  private async flag(key: string, whenMissing: boolean): Promise<boolean> {
    const r = await sql<{ enabled: boolean }>`
      SELECT enabled FROM ops.system_feature_flag WHERE flag_key = ${key}`.execute(this.db);
    return r.rows[0]?.enabled ?? whenMissing;
  }

  tryStart(runId: string, kind: RunKind, maxConcurrent: number): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('wiki-crawl-run-admission', 0))`.execute(trx);
      const running = await sql<{ n: string }>`
        SELECT count(*) AS n FROM wiki.crawl_run WHERE run_kind = ${kind} AND status = 'RUNNING'`.execute(
        trx,
      );
      if (Number(running.rows[0]?.n ?? 0) >= maxConcurrent) return false;
      const started = await sql`
        UPDATE wiki.crawl_run SET status = 'RUNNING', started_at = now(), updated_at = now()
         WHERE id = ${runId}::uuid AND status = 'QUEUED' RETURNING id`.execute(trx);
      return started.rows.length > 0;
    });
  }

  async progress(runId: string, c: RunCounts): Promise<void> {
    await sql`
      UPDATE wiki.crawl_run
         SET fetched_count = ${c.fetched}, snapshot_stored_count = ${c.stored}, snapshot_error_count = ${c.errors},
             not_fetched_count = ${c.notFetched}, blocked_proxy_count = ${c.blockedProxy}, targets_processed = ${c.targetsProcessed},
             targets_failed = ${c.targetsFailed}, cost_usd_micros = ${c.costUsdMicros}, updated_at = now()
       WHERE id = ${runId}::uuid AND status = 'RUNNING'`.execute(this.db);
  }

  async heartbeat(runId: string): Promise<void> {
    await sql`UPDATE wiki.crawl_run SET updated_at = now() WHERE id = ${runId}::uuid AND status = 'RUNNING'`.execute(
      this.db,
    );
  }

  async finish(runId: string, from: 'QUEUED' | 'RUNNING', d: RunFinish): Promise<void> {
    await sql`
      UPDATE wiki.crawl_run
         SET status = ${d.status}, error_code = ${d.errorCode}, summary_json = ${JSON.stringify(d.summary)}::jsonb,
             fetched_count = ${d.counts.fetched}, snapshot_stored_count = ${d.counts.stored}, snapshot_error_count = ${d.counts.errors},
             not_fetched_count = ${d.counts.notFetched}, blocked_proxy_count = ${d.counts.blockedProxy},
             targets_processed = ${d.counts.targetsProcessed}, targets_failed = ${d.counts.targetsFailed},
             cost_usd_micros = ${d.counts.costUsdMicros}, finished_at = now(), updated_at = now()
       WHERE id = ${runId}::uuid AND status = ${from}`.execute(this.db);
  }

  async abandonStale(olderThan: Date): Promise<number> {
    const r = await sql`
      UPDATE wiki.crawl_run
         SET status = 'FAILED', error_code = 'RUN_ABANDONED', finished_at = now(), updated_at = now()
       WHERE status = 'RUNNING' AND updated_at < ${olderThan} RETURNING id`.execute(this.db);
    return r.rows.length;
  }

  boundTargets(season: string, country: string | null, limit: number): Promise<CrawlTargetRow[]> {
    return this.repo.listBoundTargets(season, country, limit);
  }

  findTarget(targetKey: string): Promise<CrawlTargetRow | undefined> {
    return this.repo.findTargetByKey(targetKey);
  }

  /**
   * `econ.wiki_spend_gate()` (SECURITY DEFINER, EXECUTE for `wiki_writer`): the breaker, its flag and the rolling Wiki spend are read inside the database, which is
   * the only place `econ.breaker_state` and `econ.call_budget` are readable. Anything but a clear `OPEN` is closed.
   */
  spendGate(): SpendGate {
    return {
      check: async () => {
        const r = await sql<{
          open: boolean;
          reason: string;
        }>`SELECT open, reason FROM econ.wiki_spend_gate()`.execute(this.db);
        const row = r.rows[0];
        if (row?.open === true) return { open: true };
        return { open: false, reason: row?.reason === 'WIKI_SPEND_CAP' ? 'WIKI_SPEND_CAP' : 'SCALE_PAUSED' };
      },
    };
  }
}
