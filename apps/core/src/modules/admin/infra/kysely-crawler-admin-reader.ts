import { sql } from 'kysely';
import { toKysely, type Database, type TxScope } from '@prometheus/db';
import type { AllowlistRow, CrawlRunRow, CrawlTargetRow, CrawlerAdminReadPort } from '../app/ops-ports.js';

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

/** The crawler controls' read side on the `ops_api_server` pool: SELECT on the allow-list, the targets, the snapshots and `wiki.crawl_run` (0022), never a write. */
export class KyselyCrawlerAdminReader implements CrawlerAdminReadPort {
  constructor(private readonly db: Database) {}

  async allowlist(tx?: TxScope): Promise<readonly AllowlistRow[]> {
    const { rows } = await sql<{
      host: string;
      country_iso2: string;
      org_kind: string;
      allow_subdomains: boolean;
      default_fetch_mode: 'HTTP_FIRST' | 'JS_CATALOG';
      active: boolean;
      notes: string | null;
      updated_at: Date;
    }>`SELECT host, country_iso2, org_kind, allow_subdomains, default_fetch_mode, active, notes, updated_at
         FROM wiki.official_domain_allowlist ORDER BY host`.execute(
      tx === undefined ? this.db : toKysely(tx),
    );
    return rows.map((r) => ({
      host: r.host,
      countryIso2: r.country_iso2,
      orgKind: r.org_kind,
      allowSubdomains: r.allow_subdomains,
      defaultFetchMode: r.default_fetch_mode,
      active: r.active,
      notes: r.notes,
      updatedAt: r.updated_at.toISOString(),
    }));
  }

  async targets(tx: TxScope): Promise<readonly CrawlTargetRow[]> {
    const { rows } = await sql<{
      target_key: string;
      country_iso2: string;
      layer_hint: string;
      seed_urls_json: string[];
      max_depth: number;
      max_pages: number;
      active: boolean;
      bound_layer: string | null;
      bound_node_key: string | null;
      season: string | null;
      last_crawled_at: Date | null;
      updated_at: Date;
      snap_at: Date | null;
      snap_status: number | null;
      snap_error: string | null;
      run_status: string | null;
      run_mode: string | null;
      run_finished: Date | null;
    }>`
      SELECT t.target_key, t.country_iso2, t.layer_hint, t.seed_urls_json, t.max_depth, t.max_pages, t.active, t.bound_layer, t.bound_node_key, t.season,
             t.last_crawled_at, t.updated_at,
             s.fetched_at AS snap_at, s.http_status AS snap_status, s.error_code AS snap_error,
             r.status AS run_status, r.mode AS run_mode, r.finished_at AS run_finished
        FROM wiki.crawl_target t
        LEFT JOIN LATERAL (SELECT fetched_at, http_status, error_code FROM wiki.source_snapshot x WHERE x.target_id = t.id ORDER BY fetched_at DESC LIMIT 1) s ON true
        LEFT JOIN LATERAL (SELECT status, mode, finished_at FROM wiki.crawl_run c WHERE c.target_key = t.target_key ORDER BY created_at DESC LIMIT 1) r ON true
       ORDER BY t.target_key`.execute(toKysely(tx));
    return rows.map((r) => ({
      targetKey: r.target_key,
      countryIso2: r.country_iso2,
      layerHint: r.layer_hint,
      seedUrls: r.seed_urls_json,
      maxDepth: r.max_depth,
      maxPages: r.max_pages,
      active: r.active,
      boundLayer: r.bound_layer,
      boundNodeKey: r.bound_node_key,
      season: r.season,
      lastCrawledAt: iso(r.last_crawled_at),
      updatedAt: r.updated_at.toISOString(),
      latestSnapshot:
        r.snap_at === null || r.snap_status === null
          ? null
          : { fetchedAt: r.snap_at.toISOString(), httpStatus: r.snap_status, errorCode: r.snap_error },
      latestRun:
        r.run_status === null || r.run_mode === null
          ? null
          : { status: r.run_status, mode: r.run_mode, finishedAt: iso(r.run_finished) },
    }));
  }

  async runs(tx: TxScope, limit: number): Promise<readonly CrawlRunRow[]> {
    const { rows } = await sql<{
      id: string;
      run_kind: string;
      mode: string;
      target_key: string | null;
      country_iso2: string | null;
      season: string | null;
      status: string;
      error_code: string | null;
      fetched_count: number;
      snapshot_stored_count: number;
      snapshot_error_count: number;
      not_fetched_count: number;
      blocked_proxy_count: number;
      targets_processed: number;
      targets_failed: number;
      started_at: Date | null;
      finished_at: Date | null;
      created_at: Date;
    }>`SELECT id, run_kind, mode, target_key, country_iso2, season, status, error_code, fetched_count, snapshot_stored_count, snapshot_error_count,
              not_fetched_count, blocked_proxy_count, targets_processed, targets_failed, started_at, finished_at, created_at
         FROM wiki.crawl_run ORDER BY created_at DESC, id DESC LIMIT ${limit}`.execute(toKysely(tx));
    return rows.map((r) => ({
      id: r.id,
      runKind: r.run_kind,
      mode: r.mode,
      targetKey: r.target_key,
      countryIso2: r.country_iso2,
      season: r.season,
      status: r.status,
      errorCode: r.error_code,
      counts: {
        fetched: r.fetched_count,
        snapshot_stored: r.snapshot_stored_count,
        snapshot_error: r.snapshot_error_count,
        not_fetched: r.not_fetched_count,
        blocked_proxy: r.blocked_proxy_count,
        targets_processed: r.targets_processed,
        targets_failed: r.targets_failed,
      },
      startedAt: iso(r.started_at),
      finishedAt: iso(r.finished_at),
      createdAt: r.created_at.toISOString(),
    }));
  }

  async targetExists(tx: TxScope | undefined, targetKey: string): Promise<boolean> {
    const { rows } =
      await sql`SELECT 1 FROM wiki.crawl_target WHERE target_key = ${targetKey} AND active`.execute(
        tx === undefined ? this.db : toKysely(tx),
      );
    return rows.length > 0;
  }
}
