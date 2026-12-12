import { appendFileSync } from 'node:fs';
import pg from 'pg';

/**
 * Test-only SQL trace (ENG-T6 TECH_CONSULT-18 5): records the text of every statement a `pg` client sends, with the
 * number of bound parameters (never their values) and the transaction boundaries (`BEGIN` / `COMMIT` / `ROLLBACK` /
 * `SET LOCAL ROLE` are statements too). A refactor that claims zero behaviour change must leave the trace of every
 * settlement IT scenario byte-identical (`scripts/sql-trace.mjs`).
 */
type QueryFn = (this: unknown, ...args: unknown[]) => unknown;

export interface TraceEntry {
  readonly sql: string;
  readonly params: number;
}

/** One transaction (BEGIN..COMMIT/ROLLBACK) or one standalone statement of one connection. */
type Unit = readonly TraceEntry[];

let current: Unit[] | null = null;
const open = new WeakMap<object, TraceEntry[]>();
let installed = false;

const BEGIN = /^(begin|start transaction)\b/i;
const END = /^(commit|rollback|end)\b/i;

function record(client: object, entry: TraceEntry): void {
  if (current === null) return;
  const tx = open.get(client);
  if (tx !== undefined) {
    tx.push(entry);
    if (END.test(entry.sql)) {
      open.delete(client);
      current.push(tx);
    }
  } else if (BEGIN.test(entry.sql)) open.set(client, [entry]);
  else current.push([entry]);
}

/**
 * The DBOS system database and the scheduler ticks run on their own clock: they are not the application's SQL, so they are
 * excluded; what is compared is the multiset of units of the application's own traffic.
 */
const isBackground = (u: Unit): boolean =>
  u.some((e) => /dbos_core|pg_try_advisory_xact_lock|pg_stat_activity/i.test(e.sql));

const normalize = (text: string): string =>
  text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, '<ts>');

function install(): void {
  if (installed) return;
  installed = true;
  const proto = pg.Client.prototype as unknown as { query: QueryFn };
  const real = proto.query;
  proto.query = function (this: unknown, ...args: unknown[]): unknown {
    if (current !== null) {
      const first: unknown = args[0];
      const config = typeof first === 'string' ? undefined : (first as { text?: string; values?: unknown[] });
      const text = typeof first === 'string' ? first : config?.text;
      const values = Array.isArray(args[1]) ? args[1] : config?.values;
      if (typeof text === 'string')
        record(this as object, { sql: normalize(text), params: values?.length ?? 0 });
    }
    return real.apply(this, args);
  };
}

export function startSqlTrace(): void {
  install();
  current = [];
}

/** The units of the application's own traffic since `startSqlTrace`, order-independent (connections interleave by timing). */
export function stopSqlTrace(): string[] {
  const units = (current ?? []).filter((u) => !isBackground(u));
  current = null;
  return units.map((u) => u.map((e) => `${e.params} | ${e.sql}`).join('\n  ')).sort();
}

export function appendTrace(file: string, id: string, trace: readonly string[]): void {
  appendFileSync(file, `${JSON.stringify({ id, trace })}\n`);
}
