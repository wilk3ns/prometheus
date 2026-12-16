import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { currentTxScope, type TxClass, type TxScopeView } from '../src/index.js';

/**
 * Test-only transaction probe (ENG-T8 ADR-S-T8-14). It records, per transaction attempt opened by `runTx` inside a traced scenario,
 * the statements the unit of work sent and the vendor calls made while L0 was held.
 *
 * Attribution is structural: a statement belongs to a transaction because `runTx` marked its async context as recording (after
 * `BEGIN`, before `COMMIT`), and to a scenario because it ran inside {@link traceScenario}. Connection setup, `BEGIN` / `COMMIT`, the
 * DBOS system database and every background timer (their own async contexts) never reach the trace, so nothing is filtered by text.
 */
type QueryFn = (this: unknown, ...args: unknown[]) => unknown;

export interface TracedStatement {
  /** Whitespace-collapsed. */
  readonly sql: string;
  /** The first statement of every attempt: the one-round-trip `SET LOCAL` prelude (plus L0 for COMMERCE). */
  readonly prelude: boolean;
  /** Bound parameter values as strings, for in-memory analysis only: they are never written to a baseline. */
  readonly params: readonly string[];
}

export interface TracedTx {
  readonly cls: TxClass;
  readonly label: string | undefined;
  readonly statements: readonly TracedStatement[];
  /** Vendor calls refused (or made) while L0 was held, in order. */
  readonly vendorCalls: readonly string[];
  /** Distinct connections the unit of work sent statements on: more than one means a query bypassed the transaction handle. */
  readonly connections: number;
}

interface Open {
  readonly statements: TracedStatement[];
  readonly clients: Set<unknown>;
  /** `COMMIT` / `ROLLBACK` seen: the attempt is over. Only transaction boundaries are read from text here, never statement content. */
  ended: boolean;
}

interface Session {
  readonly txs: Map<TxScopeView, Open>;
  /** Queries inside a recording transaction that carry no text (Submittable / cursor): not traceable, so counted and asserted zero. */
  dropped: number;
}

/** How long a scenario's transactions may still be open after the scenario returned (a fire-and-forget tail), before the trace fails. */
export const OPEN_ATTEMPT_WAIT_MS = 5000;

/** A tail that was started but has not yet sent its BEGIN (it is still acquiring a connection) is invisible to the probe; this short pause lets it register. Best effort, and the known limit of the wait. */
const REGISTER_PAUSE_MS = 50;

const sessions = new AsyncLocalStorage<Session>();
let installed = false;

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

function install(): void {
  if (installed) return;
  installed = true;
  const proto = pg.Client.prototype as unknown as { query: QueryFn };
  const real = proto.query;
  proto.query = function (this: unknown, ...args: unknown[]): unknown {
    const session = sessions.getStore();
    const scope = currentTxScope();
    if (session !== undefined && scope !== undefined) {
      // an attempt is registered at its first query (BEGIN), so a scenario that returns before the prelude is sent still waits for it
      const open = session.txs.get(scope) ?? { statements: [], clients: new Set<unknown>(), ended: false };
      session.txs.set(scope, open);
      const first: unknown = args[0];
      const config = typeof first === 'string' ? undefined : (first as { text?: string; values?: unknown[] });
      const text = typeof first === 'string' ? first : config?.text;
      if (scope.recording) {
        const values = Array.isArray(args[1]) ? args[1] : config?.values;
        if (typeof text === 'string') {
          open.clients.add(this);
          open.statements.push({
            sql: collapse(text),
            prelude: open.statements.length === 0,
            params: (values ?? []).map((v) => String(v)),
          });
        } else session.dropped += 1;
      } else if (typeof text === 'string' && /^\s*(commit|rollback|end)\b/i.test(text)) open.ended = true;
    }
    return real.apply(this, args);
  };
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `scenario`; every transaction attempt it (and only it) opens is returned in start order. A transaction the scenario left running
 * (a fire-and-forget tail) is awaited up to {@link OPEN_ATTEMPT_WAIT_MS}; past that the trace fails instead of snapshotting a moving target.
 */
export async function traceScenario<T>(
  scenario: () => Promise<T>,
  options: { readonly openAttemptWaitMs?: number } = {},
): Promise<{
  readonly value: T;
  readonly txs: readonly TracedTx[];
  /** Non-text queries (cursors, submittables) seen inside a recording transaction; a scenario that has any is not fully traced. */
  readonly dropped: number;
}> {
  install();
  const session: Session = { txs: new Map(), dropped: 0 };
  const value = await sessions.run(session, scenario);
  await pause(REGISTER_PAUSE_MS);
  const waitMs = options.openAttemptWaitMs ?? OPEN_ATTEMPT_WAIT_MS;
  const deadline = Date.now() + waitMs;
  while (
    [...session.txs].some(([scope, open]) => scope.recording || (open.statements.length === 0 && !open.ended))
  ) {
    if (Date.now() > deadline)
      throw new Error(
        `a transaction was still open ${String(waitMs)} ms after the scenario returned: the trace would be a snapshot of a moving target`,
      );
    await pause(20);
  }
  const txs = [...session.txs]
    .filter(([, open]) => open.statements.length > 0)
    .map(([scope, open]) => ({
      cls: scope.cls,
      label: scope.label,
      statements: open.statements,
      vendorCalls: [...scope.vendorCalls],
      connections: open.clients.size,
    }));
  return { value, txs, dropped: session.dropped };
}
