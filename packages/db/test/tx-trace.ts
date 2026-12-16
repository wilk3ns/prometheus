import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { currentTxScope, type TxClass, type TxScopeInfo } from '../src/index.js';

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
}

interface Session {
  readonly txs: Map<TxScopeInfo, TracedStatement[]>;
}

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
    if (session !== undefined && scope?.recording === true) {
      const first: unknown = args[0];
      const config = typeof first === 'string' ? undefined : (first as { text?: string; values?: unknown[] });
      const text = typeof first === 'string' ? first : config?.text;
      const values = Array.isArray(args[1]) ? args[1] : config?.values;
      if (typeof text === 'string') {
        const list = session.txs.get(scope) ?? [];
        session.txs.set(scope, list);
        list.push({
          sql: collapse(text),
          prelude: list.length === 0,
          params: (values ?? []).map((v) => String(v)),
        });
      }
    }
    return real.apply(this, args);
  };
}

/** Runs `scenario`; every transaction attempt it (and only it) opens is returned in start order. */
export async function traceScenario<T>(
  scenario: () => Promise<T>,
): Promise<{ readonly value: T; readonly txs: readonly TracedTx[] }> {
  install();
  const session: Session = { txs: new Map() };
  const value = await sessions.run(session, scenario);
  const txs = [...session.txs].map(([scope, statements]) => ({
    cls: scope.cls,
    label: scope.label,
    statements,
    vendorCalls: [...scope.vendorCalls],
  }));
  return { value, txs };
}
