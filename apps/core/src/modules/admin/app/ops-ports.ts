import type { AdminRole } from '@prometheus/contracts';
import type { TxScope } from '@prometheus/db';

/**
 * The ports of the admin plane's own tables and of the Wiki curator's inbox (ENG-T6 section 6 M4/M5, architect RBAC-CONFIGURABLE section 5, COMM-ARCH-T6-OPTION-B).
 * Implemented in `admin/infra`; admin never imports another module's tables except through these.
 */

export interface RolePermissionRow {
  readonly capability: string;
  readonly kind: string;
  readonly roles: readonly AdminRole[];
  readonly defaultRoles: readonly AdminRole[];
  readonly ceiling: readonly AdminRole[];
  readonly version: number;
  readonly updatedAt: string;
  readonly updatedByAdminId: string | null;
}

export interface RolePermissionSnapshot {
  /** `sum(version)`: +1 per role-set change of any row, so a stale reset is detected. */
  readonly epoch: number;
  readonly rows: readonly RolePermissionRow[];
}

/** What the definers (`ops.api_set_role_permission`, `ops.api_reset_role_permissions`) refuse, as a closed set. */
export type RolePermissionRefusal =
  | 'LOCKED'
  | 'NO_CHANGE'
  | 'UNKNOWN'
  | 'STALE'
  | 'ARGS_INVALID'
  /** STEP_UP_*, PAYLOAD_UNBOUND, ADMIN_ROLE, CAPABILITY_NOT_GRANTED: the proof was refused inside the database. */
  | 'STEP_UP_REFUSED';

export class RolePermissionRefusedError extends Error {
  override readonly name = 'RolePermissionRefusedError';
  constructor(readonly refusal: RolePermissionRefusal) {
    super(`role permission change refused: ${refusal}`);
  }
}

export interface RoleChange {
  readonly capability: string;
  readonly before: readonly AdminRole[];
  readonly after: readonly AdminRole[];
  readonly changeId: number;
}

export interface RolePermissionPort {
  /** A committed read (the `/step-up/options` preflight, before a challenge is stored). */
  snapshot(): Promise<RolePermissionSnapshot>;
  snapshotIn(tx: TxScope): Promise<RolePermissionSnapshot>;
  /** Throws `RolePermissionRefusedError`; the definer re-checks the proof, the payload hash, the locks and the version. */
  set(
    tx: TxScope,
    input: {
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly capability: string;
      readonly roles: readonly AdminRole[];
      readonly expectedVersion: number;
      readonly reason: string;
    },
  ): Promise<RoleChange & { readonly version: number }>;
  reset(
    tx: TxScope,
    input: {
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly expectedEpoch: number;
      readonly reason: string;
    },
  ): Promise<{ readonly epoch: number; readonly changed: readonly RoleChange[] }>;
}

export interface FeatureFlagPort {
  /**
   * Writes exactly ONE flag inside the admin's transaction (trigger K re-checks, in the database, that a consumed step-up for the flag's action exists).
   * `undefined` when the flag does not exist.
   */
  set(
    tx: TxScope,
    input: {
      readonly flagKey: string;
      readonly enabled: boolean;
      readonly adminId: string;
      readonly reason: string;
    },
  ): Promise<{ readonly before: boolean; readonly after: boolean } | undefined>;
}

/** The curator-request row an admin step-up writes (architect C1 section 5.2): the signed payload verbatim and the proof that signed it. */
export interface CuratorRequestRow {
  readonly id: string;
  readonly kind: string;
  readonly layer: string | null;
  readonly nodeKey: string | null;
  readonly season: string | null;
  readonly expectedVersion: number | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly payloadSha256: string;
  readonly reason: string;
  readonly adminId: string;
  readonly challengeSha256: string;
  readonly assertion: Readonly<Record<string, unknown>>;
  readonly credentialIdB64u: string;
  readonly assertedSignCount: number;
}

export type CuratorRequestStatus =
  | 'QUEUED'
  | 'APPLIED'
  | 'NOOP_ALREADY'
  | 'REJECTED_STEP_UP'
  | 'REJECTED_STALE_VERSION'
  | 'REJECTED_INVALID'
  | 'REJECTED_ROLE';

export interface CuratorInboxPort {
  /** `inserted` is false when the dedupe key already exists; `existing` then carries the stored hash and status (same hash = a replay, another = a conflict). */
  enqueue(
    tx: TxScope,
    row: CuratorRequestRow,
  ): Promise<
    | { readonly inserted: true }
    | {
        readonly inserted: false;
        readonly existing: { readonly payloadSha256: string; readonly status: CuratorRequestStatus };
      }
  >;
  status(
    tx: TxScope,
    requestId: string,
  ): Promise<{ readonly status: CuratorRequestStatus; readonly detailCode: string | null } | undefined>;
}

/**
 * `BREAKER_CLEAR` (COMM-ARCH-T6-OPTION-B): the economics module clears a RED / AMBER breaker inside the admin's transaction through `econ.clear_breaker`, which
 * proves the step-up in the database. Implemented in `econ/infra`; the composition wires it, admin never imports econ. A refusal of the definer is a thrown
 * database error (the transaction is aborted and rolls back); `BreakerClearService` maps it.
 */
export interface BreakerClearPort {
  clear(
    tx: TxScope,
    input: {
      readonly breakerId: string;
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly reason: string;
    },
  ): Promise<{ readonly fromState: string }>;
}

/** The curator outcomes that call for a P1 and have none yet (the curator writes the outcome; the ops-api, which holds the ticket grants, raises the ticket). */
export interface RejectedRequestSource {
  unticketed(limit: number): Promise<ReadonlyArray<{ readonly requestId: string; readonly detail: string }>>;
  /** Requests the curator closed as `APPLY_ERROR` that never had a ticket. */
  applyErrors(limit: number): Promise<ReadonlyArray<{ readonly requestId: string; readonly kind: string }>>;
  /** Urgent quarantines with no outcome after `olderThanMinutes` and no OPEN ticket, none raised in the last 24 hours (N-8: a resolved ticket is re-raised once per 24 h while the request is still unapplied). */
  stuckUrgent(
    limit: number,
    olderThanMinutes: number,
  ): Promise<ReadonlyArray<{ readonly requestId: string; readonly source: string }>>;
}

export interface AllowlistRow {
  readonly host: string;
  readonly countryIso2: string;
  readonly orgKind: string;
  readonly allowSubdomains: boolean;
  readonly defaultFetchMode: 'HTTP_FIRST' | 'JS_CATALOG';
  readonly active: boolean;
  readonly notes: string | null;
  readonly updatedAt: string;
}

export interface CrawlTargetRow {
  readonly targetKey: string;
  readonly countryIso2: string;
  readonly layerHint: string;
  readonly seedUrls: readonly string[];
  readonly maxDepth: number;
  readonly maxPages: number;
  readonly active: boolean;
  readonly boundLayer: string | null;
  readonly boundNodeKey: string | null;
  readonly season: string | null;
  readonly lastCrawledAt: string | null;
  readonly updatedAt: string;
  readonly latestSnapshot: {
    readonly fetchedAt: string;
    readonly httpStatus: number;
    readonly errorCode: string | null;
  } | null;
  readonly latestRun: {
    readonly status: string;
    readonly mode: string;
    readonly finishedAt: string | null;
  } | null;
}

export interface CrawlRunRow {
  readonly id: string;
  readonly runKind: string;
  readonly mode: string;
  readonly targetKey: string | null;
  readonly countryIso2: string | null;
  readonly season: string | null;
  readonly status: string;
  readonly errorCode: string | null;
  readonly counts: Readonly<Record<string, number>>;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly createdAt: string;
}

/** Read side of the crawler controls (ops_api holds SELECT on the three tables, never a write). */
export interface CrawlerAdminReadPort {
  /** `tx` undefined = a committed read (the `/step-up/options` preflight runs before any transaction of the action). */
  allowlist(tx?: TxScope): Promise<readonly AllowlistRow[]>;
  targets(tx: TxScope): Promise<readonly CrawlTargetRow[]>;
  runs(tx: TxScope, limit: number): Promise<readonly CrawlRunRow[]>;
  targetExists(tx: TxScope | undefined, targetKey: string): Promise<boolean>;
}

export interface BreakerRow {
  readonly breakerId: string;
  readonly state: 'GREEN' | 'YELLOW' | 'RED';
  readonly metrics: Readonly<Record<string, unknown>>;
  readonly lastEvaluatedAt: string | null;
  readonly trippedAt: string | null;
  readonly clearedAt: string | null;
}
export interface BreakerFlagRow {
  readonly flagKey: string;
  readonly enabled: boolean;
  readonly source: string;
}
/** One row of `ops.system_feature_flag` as the cockpit lists it (`reason` is the staff's own scrubbed note of the last change). */
export interface FeatureFlagRow {
  readonly flagKey: string;
  readonly enabled: boolean;
  readonly source: string;
  readonly reason: string | null;
  readonly updatedAt: string;
}
export interface AiTelemetry {
  /** Per subsystem over the window: calls, spend, and the call count of every outcome. */
  readonly subsystems: readonly {
    readonly subsystem: string;
    readonly calls: number;
    readonly costUsd: number;
    readonly outcomes: Readonly<Record<string, number>>;
  }[];
  /** Spend per UTC day, oldest first. */
  readonly dailyCostUsd: readonly { readonly day: string; readonly costUsd: number }[];
}
export interface PayoutRow {
  readonly id: string;
  readonly refereeOrderId: string;
  readonly beneficiaryKind: string;
  readonly beneficiaryRef: string;
  readonly amountEurCents: number;
  readonly status: string;
  readonly createdAt: string;
}
export interface AuditLogRow {
  readonly id: number;
  readonly eventUuid: string;
  readonly adminUserId: string | null;
  readonly adminRole: string;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly reason: string;
  readonly createdAt: string;
}

/** The audit-log search (C-13): exact codes and ids only, never free text, so no personal selector can ride a URL. Every field narrows; the caller's role scope applies on top. */
export interface AuditLogFilter {
  readonly action?: string | undefined;
  readonly targetType?: string | undefined;
  readonly adminUserId?: string | undefined;
  readonly from?: Date | undefined;
  readonly to?: Date | undefined;
}

/**
 * The read side of M2/M6 (ENG-T6 section 6): the breakers, the AI spend, the partner payouts and the admin audit log. Reads only, on the ops-api pool; none of it holds a
 * student's name, address or document (the audit log is zero-PII by construction, `cleanAudit`).
 */
export interface EconomicsReadPort {
  breakers(
    tx: TxScope,
  ): Promise<{ readonly breakers: readonly BreakerRow[]; readonly flags: readonly BreakerFlagRow[] }>;
  /** Every feature flag, by key (the breaker board lists only the nine the breakers drive). */
  flags(tx: TxScope): Promise<readonly FeatureFlagRow[]>;
  aiTelemetry(tx: TxScope, windowDays: number): Promise<AiTelemetry>;
  payouts(tx: TxScope, limit: number): Promise<readonly PayoutRow[]>;
  /** Newest first; `beforeId` pages backwards. The IP hash is never returned. `actions` is the caller's AUDIT_LOG_BY_ROLE scope, applied INSIDE the query (an empty list reads nothing). */
  auditLog(
    tx: TxScope,
    limit: number,
    beforeId: number | undefined,
    actions: 'ALL' | readonly string[],
    filter?: AuditLogFilter,
  ): Promise<readonly AuditLogRow[]>;
}
