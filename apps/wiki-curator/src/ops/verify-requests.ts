import type { Database } from '@prometheus/db';
import { WikiLayer } from '@prometheus/contracts';
import type { NodeTarget } from '../curator/pipeline.js';
import type { WikiLayerStore } from '../persistence/wiki-layer-repository.js';
import type { WikiRepository } from '../persistence/wiki-repository.js';

/**
 * `wiki-curator serve-verify-requests` (ENG-T5 ADR-S-T5-01): the curator is the SOLE Wiki writer, so the core never calls
 * it; the core leaves a PII-free row in `apps.wiki_verify_request` for every BASELINE node a Blueprint compile is waiting
 * on, and the curator reads that inbox. Every `intervalMs` it takes the newest-first-by-age 20 requests of the last 24 h,
 * keeps those whose node is STILL BASELINE at the requested version, resolves the crawl target (`target_key = node_key`;
 * none -> P1 `WIKI_VERIFY_UNBOUND`, a model never picks a target) and starts WF-03 under its deterministic id WITHOUT
 * waiting. DBOS dedupe of `wiki-verify:{layer}:{node}:{season}:{version}` is the single-flight: any number of buyers
 * waiting on one node cost one run (<= $0.50 / node, daily WIKI_DEEP_VERIFY breaker).
 */
export const VERIFY_INBOX_BATCH = 20;
export const VERIFY_INBOX_WINDOW_HOURS = 24;
export const VERIFY_POLL_MS = 10_000;

export interface VerifyRequestRow {
  readonly layer: WikiLayer;
  readonly nodeKey: string;
  readonly season: string;
  readonly expectedVersion: number;
  readonly requestedAt: Date;
}

export interface VerifyRequestSource {
  pending(limit: number): Promise<VerifyRequestRow[]>;
}

/** Reads the inbox as `wiki_writer` (SELECT only; the core owns the writes). */
export class KyselyVerifyRequestSource implements VerifyRequestSource {
  constructor(private readonly db: Database) {}

  async pending(limit: number): Promise<VerifyRequestRow[]> {
    const rows = await this.db
      .selectFrom('apps.wiki_verify_request')
      .select(['layer', 'node_key', 'season', 'expected_version', 'requested_at'])
      .where('requested_at', '>', new Date(Date.now() - VERIFY_INBOX_WINDOW_HOURS * 3_600_000))
      .orderBy('requested_at')
      .limit(limit)
      .execute();
    return rows.map((r) => ({
      layer: WikiLayer.parse(r.layer),
      nodeKey: r.node_key,
      season: r.season,
      expectedVersion: r.expected_version,
      requestedAt: r.requested_at,
    }));
  }
}

export interface VerifyTickReport {
  readonly seen: number;
  readonly started: number;
  readonly skipped: number;
  readonly unbound: number;
  readonly failed: number;
}

export interface VerifyServerDeps {
  readonly source: VerifyRequestSource;
  readonly layers: Pick<WikiLayerStore, 'findNode'>;
  readonly targets: Pick<WikiRepository, 'findTargetByKey'>;
  /** `startVerify` in the long-running server, `verify` (awaited) in `--once` mode. */
  readonly start: (target: NodeTarget, version: number) => Promise<unknown>;
  readonly log: (event: Record<string, unknown>) => void;
}

export class VerifyRequestServer {
  private readonly reportedUnbound = new Set<string>();

  constructor(private readonly d: VerifyServerDeps) {}

  async tick(): Promise<VerifyTickReport> {
    const rows = await this.d.source.pending(VERIFY_INBOX_BATCH);
    let started = 0;
    let skipped = 0;
    let unbound = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        const node = await this.d.layers.findNode(row.layer, row.nodeKey);
        if (node === undefined || node.depth !== 'BASELINE' || node.version !== row.expectedVersion) {
          skipped += 1;
          continue;
        }
        const target = await this.d.targets.findTargetByKey(row.nodeKey);
        if (target === undefined) {
          unbound += 1;
          const key = `${row.layer}:${row.nodeKey}`;
          if (!this.reportedUnbound.has(key)) {
            this.reportedUnbound.add(key);
            this.d.log({
              event: 'WIKI_VERIFY_UNBOUND',
              severity: 'P1',
              layer: row.layer,
              node_id: row.nodeKey,
            });
          }
          continue;
        }
        await this.d.start(
          {
            layer: row.layer,
            nodeKey: row.nodeKey,
            season: row.season,
            targetKey: target.targetKey,
            countryIso2: target.countryIso2,
          },
          node.version,
        );
        started += 1;
      } catch (error) {
        failed += 1;
        this.d.log({
          event: 'WIKI_VERIFY_REQUEST_FAILED',
          severity: 'P2',
          layer: row.layer,
          node_id: row.nodeKey,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    return { seen: rows.length, started, skipped, unbound, failed };
  }

  /** Polls until `signal` aborts. A failing tick is logged and the loop continues. */
  async serve(signal: AbortSignal, intervalMs: number = VERIFY_POLL_MS): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.tick();
      } catch (error) {
        this.d.log({
          event: 'WIKI_VERIFY_TICK_FAILED',
          severity: 'P1',
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, intervalMs);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }
}
