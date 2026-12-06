import { type WikiLayer } from '@prometheus/contracts';
import type { NodeTarget } from '../curator/pipeline.js';
import type { WikiLayerStore } from '../persistence/wiki-layer-repository.js';
import type { WikiRepository } from '../persistence/wiki-repository.js';

/**
 * `wiki-curator serve-verify-requests` (ENG-T5 ADR-S-T5-01): the curator is the SOLE Wiki writer, so the core never calls
 * it; the core leaves a PII-free row in `apps.wiki_verify_request` for every BASELINE node a Blueprint compile is waiting
 * on, and the curator reads that inbox. Every `intervalMs` it walks the requests of the last 24 h oldest-first BY KEYSET
 * (`(requested_at, layer, node_key, season, expected_version)`), 50 per page, up to 500 rows examined per tick, keeps those whose
 * node is STILL BASELINE at the requested version, resolves the crawl target (`target_key = node_key`; none -> P1
 * `WIKI_VERIFY_UNBOUND`, a model never picks a target) and starts WF-03 under its deterministic id WITHOUT waiting. The cap is on
 * STARTS (a paid unit of work), never on rows read: the curator cannot delete a request it has satisfied, so a fixed
 * "first N rows" would be filled by already-handled requests and starve every newer one (TECH_CONSULT-12 HIGH-2). DBOS dedupe of
 * `wiki-verify:{layer}:{node}:{season}:{version}` is the single-flight: any number of buyers waiting on one node cost one run
 * (<= $0.50 / node, daily WIKI_DEEP_VERIFY breaker).
 */
export const VERIFY_INBOX_PAGE = 50;
export const VERIFY_INBOX_MAX_EXAMINED = 500;
export const VERIFY_MAX_STARTS_PER_TICK = 50;
/** The set of already-reported unbound nodes is forgotten daily and never holds more than this many keys. */
export const VERIFY_UNBOUND_MEMORY = 1000;
export const VERIFY_INBOX_WINDOW_HOURS = 24;
export const VERIFY_POLL_MS = 10_000;

export interface VerifyRequestRow {
  readonly layer: WikiLayer;
  readonly nodeKey: string;
  readonly season: string;
  readonly expectedVersion: number;
  readonly requestedAt: Date;
}

/** Position in the inbox's total order. */
export type VerifyRequestCursor = Pick<
  VerifyRequestRow,
  'requestedAt' | 'layer' | 'nodeKey' | 'season' | 'expectedVersion'
>;

export interface VerifyRequestSource {
  /** The next `limit` requests of the 24 h window strictly after `after` (`null` = from the start), oldest first. */
  page(after: VerifyRequestCursor | null, limit: number): Promise<VerifyRequestRow[]>;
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
  /** Overrides of the scan bounds (tests; production uses the constants). */
  readonly bounds?: { readonly page?: number; readonly maxExamined?: number; readonly maxStarts?: number };
  readonly now?: () => number;
}

const DAY_MS = 86_400_000;

export class VerifyRequestServer {
  private reportedUnbound = new Set<string>();
  private reportedSince: number;

  constructor(private readonly d: VerifyServerDeps) {
    this.reportedSince = (d.now ?? Date.now)();
  }

  async tick(): Promise<VerifyTickReport> {
    const page = this.d.bounds?.page ?? VERIFY_INBOX_PAGE;
    const maxExamined = this.d.bounds?.maxExamined ?? VERIFY_INBOX_MAX_EXAMINED;
    const maxStarts = this.d.bounds?.maxStarts ?? VERIFY_MAX_STARTS_PER_TICK;
    this.forgetOldUnbound();
    let seen = 0;
    let started = 0;
    let skipped = 0;
    let unbound = 0;
    let failed = 0;
    let cursor: VerifyRequestCursor | null = null;
    while (seen < maxExamined && started < maxStarts) {
      const want = Math.min(page, maxExamined - seen);
      const rows = await this.d.source.page(cursor, want);
      for (const row of rows) {
        seen += 1;
        if (started >= maxStarts) break;
        try {
          const node = await this.d.layers.findNode(row.layer, row.nodeKey);
          if (node === undefined || node.depth !== 'BASELINE' || node.version !== row.expectedVersion) {
            skipped += 1;
            continue;
          }
          const target = await this.d.targets.findTargetByKey(row.nodeKey);
          if (target === undefined) {
            unbound += 1;
            this.reportUnbound(row);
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
      const last = rows.at(-1);
      if (last === undefined || rows.length < want) break; // a short page: the 24 h window is exhausted
      cursor = last;
    }
    return { seen, started, skipped, unbound, failed };
  }

  /** One P1 per unbound node per day (a model never picks a target); the memory is bounded, so a flood re-logs instead of growing. */
  private reportUnbound(row: VerifyRequestRow): void {
    const key = `${row.layer}:${row.nodeKey}`;
    if (this.reportedUnbound.has(key)) return;
    if (this.reportedUnbound.size < VERIFY_UNBOUND_MEMORY) this.reportedUnbound.add(key);
    this.d.log({ event: 'WIKI_VERIFY_UNBOUND', severity: 'P1', layer: row.layer, node_id: row.nodeKey });
  }

  private forgetOldUnbound(): void {
    const at = (this.d.now ?? Date.now)();
    if (at - this.reportedSince < DAY_MS) return;
    this.reportedUnbound = new Set();
    this.reportedSince = at;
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
