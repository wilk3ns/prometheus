import type { AllowlistEntry, LayerHint, WikiLayer, WikiRequestKind } from '@prometheus/contracts';
import type { Materializer } from '../curator/materializer.js';
import type { WikiLayerStore } from '../persistence/wiki-layer-repository.js';
import type { RequestEvidence } from './request-verifier.js';

/**
 * Ports of the backoffice inbox (architect C1 section 5.2, option-B memo section 3.2). The curator's `wiki_writer` transaction of ONE request sees the world only
 * through `InboxTx`; the processor and the apply steps never touch SQL, so each is testable against a fake and the Kysely implementation is one adapter.
 */
export type CuratorOutcome =
  | 'APPLIED'
  | 'NOOP_ALREADY'
  | 'REJECTED_STEP_UP'
  | 'REJECTED_STALE_VERSION'
  | 'REJECTED_INVALID'
  | 'REJECTED_ROLE';

/** A row of `apps.wiki_curator_request`, as stored. */
export interface InboxRequestRow {
  readonly id: string;
  readonly kind: WikiRequestKind;
  readonly source: 'BACKOFFICE' | 'CB04_BREAKER';
  readonly layer: WikiLayer | null;
  readonly nodeKey: string | null;
  readonly season: string | null;
  readonly expectedVersion: number | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly payloadSha256: string;
  readonly reason: string;
  readonly createdAt: Date;
  /** The proof columns (all null for a `CB04_BREAKER` row: the row's CHECKs bind them to `source`). */
  readonly requestedByAdminId: string | null;
  readonly challengeSha256: string | null;
  readonly assertionJson: unknown;
  readonly credentialId: Uint8Array | null;
  readonly assertedSignCount: number | null;
}

/** What the receipt of an applied backoffice action records (`wiki.human_edit_receipt`, ADR-020). */
export interface ReceiptDraft {
  readonly action:
    | 'FIELD_EDIT'
    | 'UNQUARANTINE'
    | 'MANUAL_QUARANTINE'
    | 'DISPLAY_NAMES'
    | 'SCHEMA_DECISION'
    | 'ALLOWLIST_UPSERT'
    | 'CRAWL_TARGET_UPSERT'
    | 'CRAWL_RUN_TRIGGER'
    | 'SEASONAL_BUILD_TRIGGER';
  readonly layer?: WikiLayer;
  readonly nodeKey?: string;
  readonly season?: string;
  readonly fieldPath?: string;
  readonly before?: unknown;
  readonly after?: unknown;
  readonly lockApplied?: boolean;
  readonly sourceUrl?: string;
  readonly verbatimQuote?: string;
  readonly nodeRevisionId?: string;
}

export interface ReceiptWrite extends ReceiptDraft {
  readonly requestId: string;
  readonly adminId: string;
  readonly adminRole: string;
  readonly reason: string;
  readonly challengeSha256: string;
  readonly credentialId: Uint8Array;
  readonly assertedSignCount: number;
  readonly payloadSha256: string;
}

export interface OutcomeWrite {
  readonly requestId: string;
  readonly outcome: CuratorOutcome;
  readonly detailCode: string | null;
  readonly nodeRevisionId: string | null;
  readonly receiptId: string | null;
}

export type UpsertResult = 'CREATED' | 'CHANGED' | 'UNCHANGED';

export interface CrawlTargetWrite {
  readonly targetKey: string;
  readonly countryIso2: string;
  readonly layerHint: LayerHint;
  readonly seedUrls: readonly string[];
  readonly maxDepth: number;
  readonly maxPages: number;
  readonly active: boolean;
  readonly boundLayer: WikiLayer | null;
  readonly boundNodeKey: string | null;
  readonly season: string | null;
}

export interface CrawlRunInsert {
  readonly requestId: string;
  readonly runKind: 'CRAWL_TARGET' | 'SEASONAL_BUILD';
  readonly mode: 'CRAWL_ONLY' | 'BASELINE_EXTRACT' | 'DEEP_VERIFY' | 'SEASONAL_BASELINE';
  readonly targetKey: string | null;
  readonly countryIso2: string | null;
  readonly season: string | null;
  /** `null`: a run the SYSTEM filed (the CB-04 paid-flag re-audit); it never counts against the manual daily cap, which counts runs of an admin. */
  readonly adminId: string | null;
}

/** The evidence a step-up verification needs, read in the request's transaction. */
export interface ProofReads {
  evidence(row: InboxRequestRow, action: string): Promise<RequestEvidence>;
}

/** The Wiki side of the apply steps. */
export interface WikiEditWrites {
  readonly layers: WikiLayerStore;
  readonly materializer: Materializer;
  revisionId(layer: WikiLayer, nodeKey: string, version: number): Promise<string | undefined>;
  decideSchemaCandidate(args: {
    readonly candidateId: string;
    readonly decision: 'ACCEPTED' | 'REJECTED';
    readonly adminId: string;
    readonly requestId: string;
  }): Promise<'DECIDED' | 'UNKNOWN' | 'SAME_DECISION' | 'NOT_PROPOSED'>;
  /** Display names live on the university row, outside the AI-owned fields: a versioned write with its own `node_revision`. */
  setDisplayNames(args: {
    readonly universityId: string;
    readonly expectedVersion: number;
    readonly names: Readonly<Record<'az' | 'ru' | 'en', string>>;
    readonly reason: string;
  }): Promise<{ readonly version: number; readonly revisionId: string } | 'STALE' | 'UNKNOWN' | 'SAME'>;
}

/** The crawler controls side of the apply steps (COMM-ARCH-T6-OPTION-B). */
export interface ControlWrites {
  loadAllowlist(): Promise<AllowlistEntry[]>;
  upsertAllowlist(entry: AllowlistEntry): Promise<UpsertResult>;
  upsertCrawlTarget(target: CrawlTargetWrite): Promise<UpsertResult>;
  findActiveCrawlTarget(targetKey: string): Promise<{ readonly countryIso2: string } | undefined>;
  /** The ACTIVE crawl target bound to a Wiki node (the one a DEEP_VERIFY run of that node needs), if any. */
  findBoundCrawlTarget(
    layer: WikiLayer,
    nodeKey: string,
  ): Promise<{ readonly targetKey: string; readonly countryIso2: string } | undefined>;
  /** The mode of the queued or running run of that kind and target, if any (single flight: there is at most one). */
  activeRun(args: {
    readonly runKind: 'CRAWL_TARGET' | 'SEASONAL_BUILD';
    readonly targetKey: string | null;
  }): Promise<{ readonly mode: string } | undefined>;
  /** Start time of the target's most recent run that actually started. */
  lastStartedRun(targetKey: string): Promise<Date | undefined>;
  manualTriggersSince(since: Date): Promise<number>;
  /** `false` = the single-flight index already holds an active run for it. */
  insertCrawlRun(run: CrawlRunInsert): Promise<boolean>;
}

export interface InboxTx extends ProofReads, WikiEditWrites, ControlWrites {
  /** `pg_try_advisory_xact_lock` on the request id: `false` when another curator replica is on it. */
  tryLock(requestId: string): Promise<boolean>;
  hasOutcome(requestId: string): Promise<boolean>;
  load(requestId: string): Promise<InboxRequestRow | undefined>;
  writeReceipt(receipt: ReceiptWrite): Promise<string>;
  writeOutcome(outcome: OutcomeWrite): Promise<void>;
}

export interface InboxStore {
  /** Requests without an outcome, in `ix_wcr_inbox` order (urgent quarantines first, then oldest). */
  pendingIds(limit: number): Promise<string[]>;
  transaction<T>(work: (tx: InboxTx) => Promise<T>): Promise<T>;
}
