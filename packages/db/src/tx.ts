import { sql, type Transaction } from 'kysely';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Database } from './factory.js';
import type { DB } from './generated/db.js';
import type { SerializableOptions } from './serializable.js';
import { L0_ACQUIRE_SQL } from './advisory-locks.js';
import { pgErrorCode } from './pg-errors.js';
import { classifyPgFailure, DbBusyError, DbSessionLostError, type PgFailureClass } from './tx-errors.js';

/**
 * THE transaction wrapper of the core (ENG-T4 consult item 1). It is the only module allowed to open a
 * transaction (`BEGIN`): a fitness test fails on any other `.transaction()` / `pool.connect()` / `BEGIN` in core
 * sources. Each class sends ONE simple-protocol prelude of `SET LOCAL` timeouts right after `BEGIN`, so the bounds
 * never depend on startup parameters (PgBouncer drops them) or on a role-level `transaction_timeout` (an
 * already-running timer cannot be shortened by `SET LOCAL`; PG17 `assign_transaction_timeout`).
 *
 *  - COMMERCE      : READ COMMITTED + L0 as statement #1, then lock_timeout 200 ms (F-2). Every L0 path.
 *  - REJECTED_GATE : the autonomous Non-EU REJECTED evidence commit (lock 2 s, 5 s total).
 *  - DEFAULT       : everything else (T-EVENT, T-CLAIM, T-REARM, quote, RVE, intake, identity, WF-21).
 */
export type TxClass = 'COMMERCE' | 'REJECTED_GATE' | 'DEFAULT';

export type TxIsolation = 'read committed' | 'repeatable read' | 'serializable';

export interface TxRetry {
  /** Total attempts including the first. */
  readonly maxAttempts: number;
  /** Base of the jittered exponential backoff between attempts, in ms. */
  readonly backoffMs: number;
}

export interface TxOptions {
  /** DEFAULT only: `serializable` for the T3 voice/identity units that need it, `repeatable read` for a multi-statement read that must see one snapshot (WF-02 wiki read). COMMERCE is always READ COMMITTED. */
  readonly isolation?: TxIsolation;
  /** DEFAULT only: extra `lock_timeout` for transactions that take row locks (RVE uses 2 s). */
  readonly lockTimeoutMs?: number;
  /** Retries serialization failures and deadlocks (40001 / 40P01) of the whole unit of work. */
  readonly retry?: TxRetry;
  /**
   * Ops CLI (`ops_admin`) and the telemetry drain (`telemetry_writer`, whose login holds no privilege of its own): `SET LOCAL ROLE <role>` right after the timeouts and BEFORE L0 (consult item 3 order). The login
   * role's own settings still apply (SET ROLE does not load role settings); the role name is a closed literal.
   */
  readonly localRole?: 'ops_admin' | 'telemetry_writer';
  /** A stable, PII-free name of the unit of work, carried by the `TX_RETRIES_EXHAUSTED` P1 log (consult-2 Q5). */
  readonly label?: string;
}

interface Prelude {
  readonly lockTimeoutMs: number | undefined;
  readonly statementMs: number;
  readonly idleMs: number;
  readonly transactionMs: number;
}

const PRELUDES: Readonly<Record<TxClass, Prelude>> = {
  COMMERCE: { lockTimeoutMs: 3000, statementMs: 5000, idleMs: 5000, transactionMs: 10_000 },
  REJECTED_GATE: { lockTimeoutMs: 2000, statementMs: 5000, idleMs: 5000, transactionMs: 5000 },
  DEFAULT: { lockTimeoutMs: undefined, statementMs: 10_000, idleMs: 5000, transactionMs: 15_000 },
};

/** The `SET LOCAL` block of a class (exported for the fitness test that compares it with `SHOW` in-transaction). */
export function preludeSql(cls: TxClass, options: TxOptions = {}): string {
  const p = PRELUDES[cls];
  const lock = cls === 'DEFAULT' ? options.lockTimeoutMs : p.lockTimeoutMs;
  const parts = [
    ...(lock === undefined ? [] : [`SET LOCAL lock_timeout = '${lock}ms'`]),
    `SET LOCAL statement_timeout = '${p.statementMs}ms'`,
    `SET LOCAL idle_in_transaction_session_timeout = '${p.idleMs}ms'`,
    `SET LOCAL transaction_timeout = '${p.transactionMs}ms'`,
  ];
  if (options.localRole !== undefined) parts.push(`SET LOCAL ROLE ${options.localRole}`);
  if (cls === 'COMMERCE') parts.push(L0_ACQUIRE_SQL, `SET LOCAL lock_timeout = '200ms'`);
  return parts.join('; ');
}

export const PRELUDE_VALUES = PRELUDES;

/**
 * The scope of one transaction attempt, carried by the async context for as long as the attempt runs. `held` is true from the
 * end of a COMMERCE prelude (L0 taken) until the unit of work returns: the vendor-call fitness hook reads it from any adapter.
 * `recording` brackets exactly the statements the unit of work sends (prelude included, `BEGIN` / `COMMIT` and connection setup
 * excluded), so a test probe can attribute statements to this transaction by construction. `vendorCalls` is written only by
 * {@link assertNoL0}; nothing in production reads it.
 */
interface TxScopeInfo {
  readonly cls: TxClass;
  readonly label: string | undefined;
  held: boolean;
  recording: boolean;
  readonly vendorCalls: string[];
  /** The scope this attempt was opened inside (a nested transaction keeps seeing the outer L0). */
  readonly outer: TxScopeInfo | undefined;
}

/**
 * What a test probe may read of a scope: a read-only view, so no production caller of {@link currentTxScope} can clear `held`
 * or `recording`. The state itself is private to this module.
 */
export interface TxScopeView {
  readonly cls: TxClass;
  readonly label: string | undefined;
  readonly held: boolean;
  readonly recording: boolean;
  readonly vendorCalls: readonly string[];
}

const txScope = new AsyncLocalStorage<TxScopeInfo>();

/** The scope of the transaction attempt the calling async context belongs to, or `undefined` outside any. */
export function currentTxScope(): TxScopeView | undefined {
  return txScope.getStore();
}

/** True while the calling async context is inside a COMMERCE transaction (L0 held). */
export function isL0Held(): boolean {
  return holdsL0(txScope.getStore());
}

function holdsL0(scope: TxScopeInfo | undefined): scope is TxScopeInfo {
  for (let s = scope; s !== undefined; s = s.outer) if (s.held) return true;
  return false;
}

/** Thrown by `assertNoL0` when a vendor port is called while L0 is held. */
export class VendorCallUnderL0Error extends Error {
  override readonly name = 'VendorCallUnderL0Error';
}

/** Called by vendor ports (payment) at entry: a vendor round trip while holding L0 would stall all commerce. */
export function assertNoL0(what: string): void {
  const scope = txScope.getStore();
  if (!holdsL0(scope)) return;
  scope.vendorCalls.push(what);
  throw new VendorCallUnderL0Error(`${what} called while L0 is held`);
}

/** Base of the default jittered backoff of serializable units of work. */
export const DEFAULT_SERIALIZABLE_BACKOFF_MS = 20;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isRetryable(failure: PgFailureClass): boolean {
  return failure === 'DEADLOCK' || failure === 'SERIALIZATION';
}

export class TxRetriesExhaustedError extends Error {
  override readonly name = 'TxRetriesExhaustedError';
}

async function once<T>(
  db: Database,
  cls: TxClass,
  options: TxOptions,
  work: (trx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  const isolation: TxIsolation =
    cls === 'DEFAULT' ? (options.isolation ?? 'read committed') : 'read committed';
  const prelude = preludeSql(cls, options);
  let inL0Prelude = true;
  const scope: TxScopeInfo = {
    cls,
    label: options.label,
    held: false,
    recording: false,
    vendorCalls: [],
    outer: txScope.getStore(),
  };
  try {
    return await txScope.run(scope, () =>
      db
        .transaction()
        .setIsolationLevel(isolation)
        .execute(async (trx) => {
          scope.recording = true;
          try {
            // ONE simple-protocol round trip: node-postgres uses the simple protocol for parameterless queries.
            await sql.raw(prelude).execute(trx);
            inL0Prelude = false;
            scope.held = cls === 'COMMERCE';
            return await work(trx);
          } finally {
            scope.held = false;
            scope.recording = false;
          }
        }),
    );
  } catch (error) {
    throw classifyPgFailure(error, { cls, inL0Prelude });
  }
}

/**
 * Runs `work` in one transaction of `cls`. `work` must be free of external side effects: deadlocks and (DEFAULT
 * serializable) serialization failures re-run it. Every failure surfaces as a typed domain error
 * (`DbBusyError`, `DbSessionLostError`) or the untouched PG error (23505, 23514, ...) for the caller to map.
 */
export async function runTx<T>(
  db: Database,
  cls: TxClass,
  work: (trx: Transaction<DB>) => Promise<T>,
  options: TxOptions = {},
): Promise<T> {
  const maxAttempts = options.retry?.maxAttempts ?? 1;
  let last: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await once(db, cls, options, work);
    } catch (error) {
      const failure = error instanceof DbBusyError ? error.failure : undefined;
      if (failure === undefined || !isRetryable(failure)) throw error;
      last = error;
      const base = options.retry?.backoffMs ?? 0;
      if (base > 0 && attempt < maxAttempts) await pause(Math.random() * base * 2 ** Math.min(attempt, 6));
    }
  }
  const lastFailure = last instanceof DbBusyError ? last.failure : undefined;
  const sqlstate = pgErrorCode(last instanceof DbBusyError ? last.cause : last);
  // no PII and no raw server detail: the class of the failure is what diagnoses a signup burst
  console.warn(
    JSON.stringify({
      service: 'db',
      event: 'TX_RETRIES_EXHAUSTED',
      severity: 'P1',
      label: options.label ?? 'unlabelled',
      cls,
      isolation: options.isolation ?? 'read committed',
      attempts: maxAttempts,
      lastFailure,
      lastSqlstate: sqlstate,
    }),
  );
  throw new TxRetriesExhaustedError(`transaction failed after ${maxAttempts} attempts`, { cause: last });
}

/** The DEFAULT-class serializable unit of work (T3 voice / identity): `runTx` with its retry policy spelled out. */
export function runSerializable<T>(
  db: Database,
  work: (trx: Transaction<DB>) => Promise<T>,
  options: SerializableOptions & { readonly label?: string } = {},
): Promise<T> {
  return runTx(db, 'DEFAULT', work, {
    isolation: 'serializable',
    // jittered exponential backoff by default: zero-backoff retries re-collide immediately under SSI (consult-2 Q5)
    retry: {
      maxAttempts: options.maxAttempts ?? 5,
      backoffMs: options.backoffMs ?? DEFAULT_SERIALIZABLE_BACKOFF_MS,
    },
    ...(options.label === undefined ? {} : { label: options.label }),
  });
}

export { DbBusyError, DbSessionLostError };
