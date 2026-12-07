import { appendFileSync } from 'node:fs';
import pg from 'pg';

/**
 * Test-only SQL trace (ENG-T6 TECH_CONSULT-18 5): records the text of every statement a `pg` client sends, with the
 * TYPE and (normalised) VALUE of every bound parameter that is not a point in time, and the transaction boundaries (`BEGIN` /
 * `COMMIT` / `ROLLBACK` / `SET LOCAL ROLE` are statements too). Ids, timestamps and random tokens are normalised (`<uuid>`,
 * `<ts>`, `<hex>`, `<epoch>`); dates are recorded as `date` only. A refactor that claims zero behaviour change must leave the
 * trace of every settlement IT scenario byte-identical (`scripts/sql-trace.mjs`).
 */
type QueryFn = (this: unknown, ...args: unknown[]) => unknown;

export interface TraceEntry {
  readonly sql: string;
  /** One `type:value` per bound parameter (a point in time is just its type). */
  readonly params: readonly string[];
}

/** One transaction (BEGIN..COMMIT/ROLLBACK) or one standalone statement of one connection. */
type Unit = readonly TraceEntry[];

let current: Unit[] | null = null;
const open = new WeakMap<object, TraceEntry[]>();
let installed = false;
let inflight = 0;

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

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g;
const EPOCH_MS = /(?<![0-9])1[5-9][0-9]{11}(?![0-9])/g;
/** a hex token with at least one letter (a plain number is a value: an amount, a count) */
const HEX_TOKEN = /(?<![0-9a-z])(?=[0-9]*[a-f])[0-9a-f]{6,}(?![0-9a-z])/gi;

/** A value with its random / clock-derived parts masked, so two runs of the same scenario render the same text. */
const maskValue = (text: string): string =>
  text.replace(UUID, '<uuid>').replace(ISO, '<ts>').replace(EPOCH_MS, '<epoch>').replace(HEX_TOKEN, '<hex>');

/** `type:value` of one bound parameter. */
export function renderParam(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) return 'date';
  if (Buffer.isBuffer(value)) return `bytes(${value.length})`;
  if (typeof value === 'string') return `string:${maskValue(value)}`;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint')
    return `${typeof value}:${maskValue(String(value))}`;
  return `json:${maskValue(JSON.stringify(value))}`;
}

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
        record(this as object, { sql: normalize(text), params: (values ?? []).map(renderParam) });
    }
    const result = real.apply(this, args);
    if (current !== null && result instanceof Promise) {
      inflight += 1;
      const done = (): void => {
        inflight -= 1;
      };
      result.then(done, done);
    }
    return result;
  };
}

export function startSqlTrace(): void {
  install();
  current = [];
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Quiesce: waits until no traced statement has been in flight for `quietMs` (an after-commit kick of the settlement driver that the
 * test did not await finishes its statements INSIDE the scenario instead of leaking into the next one), at most `maxMs`.
 */
export async function quiesceSqlTrace(quietMs = 250, maxMs = 5000): Promise<void> {
  const deadline = Date.now() + maxMs;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    if (inflight > 0) quietSince = Date.now();
    else if (Date.now() - quietSince >= quietMs) return;
    await sleep(25);
  }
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
