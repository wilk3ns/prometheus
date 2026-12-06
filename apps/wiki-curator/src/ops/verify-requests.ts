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
 *
 * Only a run THIS call created counts toward the cap (`STARTED`); joining an existing run (`EXISTS`) costs nothing, so a run in
 * flight or an ERROR'd node that still qualifies cannot burn the budget ahead of a fresh request (TECH_CONSULT-13 MEDIUM-C). An
 * `EXISTS` whose run FAILED is reported once per node per day (P1 `WIKI_VERIFY_FAILED_PENDING`): buyers wait on a node nothing
 * will verify until Ops looks. The scan position is carried ACROSS ticks and wraps at the end of the window, so a prefix of
 * requests that cannot start never pins the scan to the head.
 */
export const VERIFY_INBOX_PAGE = 50;
export const VERIFY_INBOX_MAX_EXAMINED = 500;
export const VERIFY_MAX_STARTS_PER_TICK = 50;
/** The set of already-reported unbound nodes is forgotten daily and never holds more than this many keys. */
export const VERIFY_UNBOUND_MEMORY = 1000;
export const VERIFY_INBOX_WINDOW_HOURS = 24;
export const VERIFY_POLL_MS = 10_000;

/** `STARTED` = a new run was created; `EXISTS` = the deterministic id already had one (`status` is the engine's status string). */
export type VerifyStartOutcome =
  { readonly outcome: 'STARTED' } | { readonly outcome: 'EXISTS'; readonly status: string };

/** A run that ended without a verdict: nothing will verify the node by itself. */
const FAILED_RUN_STATUSES: ReadonlySet<string> = new Set([
  'ERROR',
  'CANCELLED',
  'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
]);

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
  /** Requests joined onto an existing run (no cost). */
  readonly joined: number;
  readonly failed: number;
  /** The tick reached the end of the window (the next one starts from its head). */
  readonly wrapped: boolean;
}

export interface VerifyServerDeps {
  readonly source: VerifyRequestSource;
  readonly layers: Pick<WikiLayerStore, 'findNode'>;
  readonly targets: Pick<WikiRepository, 'findTargetByKey'>;
  /** `startVerify` in the long-running server, `verify` (awaited) in `--once` mode. */
  readonly start: (target: NodeTarget, version: number) => Promise<VerifyStartOutcome>;
  readonly log: (event: Record<string, unknown>) => void;
  /** Overrides of the scan bounds (tests; production uses the constants). */
  readonly bounds?: { readonly page?: number; readonly maxExamined?: number; readonly maxStarts?: number };
  readonly now?: () => number;
}

const DAY_MS = 86_400_000;

export class VerifyRequestServer {
  private reportedUnbound = new Set<string>();
  private reportedSince: number;
  /** Where the next tick resumes (`null` = the start of the 24 h window). */
  private cursor: VerifyRequestCursor | null = null;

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
    let joined = 0;
    let failed = 0;
    let wrapped = false;
    while (seen < maxExamined && started < maxStarts) {
      const want = Math.min(page, maxExamined - seen);
      const rows = await this.d.source.page(this.cursor, want);
      for (const row of rows) {
        if (started >= maxStarts) break; // not examined: the cursor stays on the last row that was
        seen += 1;
        this.cursor = row;
        try {
          const node = await this.d.layers.findNode(row.layer, row.nodeKey);
          if (node === undefined || node.depth !== 'BASELINE' || node.version !== row.expectedVersion) {
            skipped += 1;
            continue;
          }
          const target = await this.d.targets.findTargetByKey(row.nodeKey);
          if (target === undefined) {
            unbound += 1;
            this.reportOnce('WIKI_VERIFY_UNBOUND', row);
            continue;
          }
          const result = await this.d.start(
            {
              layer: row.layer,
              nodeKey: row.nodeKey,
              season: row.season,
              targetKey: target.targetKey,
              countryIso2: target.countryIso2,
            },
            node.version,
          );
          if (result.outcome === 'STARTED') started += 1;
          else {
            joined += 1;
            if (FAILED_RUN_STATUSES.has(result.status)) this.reportOnce('WIKI_VERIFY_FAILED_PENDING', row);
          }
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
      if (rows.length < want) {
        this.cursor = null; // a short page: the 24 h window is exhausted, the next tick starts from its head again
        wrapped = true;
        break;
      }
    }
    return { seen, started, skipped, unbound, joined, failed, wrapped };
  }

  /** One P1 per (event, node) per day; the memory is bounded and shared, so a flood re-logs instead of growing. */
  private reportOnce(
    event: 'WIKI_VERIFY_UNBOUND' | 'WIKI_VERIFY_FAILED_PENDING',
    row: VerifyRequestRow,
  ): void {
    const key = `${event}:${row.layer}:${row.nodeKey}`;
    if (this.reportedUnbound.has(key)) return;
    if (this.reportedUnbound.size < VERIFY_UNBOUND_MEMORY) this.reportedUnbound.add(key);
    this.d.log({ event, severity: 'P1', layer: row.layer, node_id: row.nodeKey });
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
