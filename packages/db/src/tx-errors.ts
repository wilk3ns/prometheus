import { pgErrorCode } from './pg-errors.js';

/**
 * Classification of database failures raised through the transaction wrapper (ENG-T4 consult item 1, error map).
 * The wrapper maps the raw PG error once; HTTP and the driver decide what to do with the typed result.
 */
export type PgFailureClass =
  | 'LOCK_TIMEOUT_L0' // 55P03 while acquiring L0 (waited > 3 s): 503 + T-REARM, client reusable
  | 'LOCK_TIMEOUT' // 55P03 after L0 (F-2): rollback immediately, retry once, M-5 cooldown
  | 'DEADLOCK' // 40P01 after L0 (F-2) or elsewhere
  | 'SERIALIZATION' // 40001 (not expected under READ COMMITTED; P1 log)
  | 'STATEMENT_TIMEOUT' // 57014: rollback, client reusable
  | 'SESSION_LOST'; // 25P03 25P04 57P01 57P05 08006 08P01 or a code-less "Connection terminated"

/** Raised for failures where the session is healthy and the unit of work may be retried or re-armed. */
export class DbBusyError extends Error {
  override readonly name = 'DbBusyError';
  constructor(
    readonly failure: Exclude<PgFailureClass, 'SESSION_LOST'>,
    override readonly cause: unknown,
  ) {
    super(`database busy: ${failure}`);
  }
}

/** Raised when the connection is dead (FATAL, terminated backend, network): never reuse the client. */
export class DbSessionLostError extends Error {
  override readonly name = 'DbSessionLostError';
  constructor(
    readonly code: string | undefined,
    readonly commitAmbiguous: boolean,
    override readonly cause: unknown,
  ) {
    super(`database session lost${code === undefined ? '' : ` (${code})`}`);
  }
}

const SESSION_LOST_CODES = new Set(['25P03', '25P04', '57P01', '57P05', '08006', '08P01', '08003', '08000']);

const TERMINATED =
  /connection terminated|not queryable|client has encountered a connection error|ECONNRESET|EPIPE/i;

export interface FailureContext {
  readonly cls: string;
  /** True while the prelude (and so the L0 statement) was running. */
  readonly inL0Prelude: boolean;
}

export function classifyPgFailure(error: unknown, ctx: FailureContext): unknown {
  if (error instanceof DbBusyError || error instanceof DbSessionLostError) return error;
  const code = pgErrorCode(error);
  if (code !== undefined) {
    if (code === '55P03')
      return new DbBusyError(
        ctx.inL0Prelude && ctx.cls === 'COMMERCE' ? 'LOCK_TIMEOUT_L0' : 'LOCK_TIMEOUT',
        error,
      );
    if (code === '40P01') return new DbBusyError('DEADLOCK', error);
    if (code === '40001') return new DbBusyError('SERIALIZATION', error);
    if (code === '57014') return new DbBusyError('STATEMENT_TIMEOUT', error);
    if (SESSION_LOST_CODES.has(code)) return new DbSessionLostError(code, true, error);
    return error;
  }
  const message = error instanceof Error ? error.message : '';
  if (TERMINATED.test(message)) return new DbSessionLostError(undefined, true, error);
  return error;
}
