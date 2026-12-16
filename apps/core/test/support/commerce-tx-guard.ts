import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { L0_ACQUIRE_SQL } from '@prometheus/db';
import type { TracedStatement, TracedTx } from '../../../../packages/db/test/tx-trace.js';

/**
 * Structural guard over `commerceTx` (ENG-T8 ADR-S-T8-14). It judges the transactions `packages/db/test/tx-trace.ts` attributed to a
 * scenario; it never reads background traffic or connection setup, because those never reach the trace.
 *
 * Four checks, all pure over a trace:
 *  1. lock order: L0 (the prelude), then L1 -> L2 -> L3 -> L4 -> L5 -> L6 never going back down, and no L1 / L2 after the campaign leaf lock (ADR-S-T7-23b section 2.2);
 *  2. no vendor call while L0 is held (the `assertNoL0` markers, kept even when the caller swallows the error);
 *  3. a declared statement budget per scenario, and no growth of the statement count with the item count (no N+1) between two runs of the same scenario;
 *  4. the ordered statements of every transaction, and the multiset of transactions, equal a hand-reviewed baseline (`test/sql-trace/<scenario>.json`).
 */

// ---- the declared lock table: THE one place that knows what a lock statement looks like --------------------------------------------
// Matched against the statement lower-cased with identifier quotes removed. Migration 0034 moves L1 / L2 behind SQL functions: change
// the two `matches` lines below (and regenerate the baselines), nothing else.
export interface LockRule {
  readonly level: string;
  readonly rank: number;
  readonly matches: (sql: string, params: readonly string[]) => boolean;
}

const rowLock = (table: string) => {
  const re = new RegExp(`\\bfrom ${table.replace('.', '\\.')}(?![\\w])[^;]*\\bfor (no key )?update\\b`);
  return (sql: string): boolean => re.test(sql);
};

export const LOCK_RULES: readonly LockRule[] = [
  { level: 'L1', rank: 1, matches: rowLock('identity.applicant') },
  { level: 'L2', rank: 2, matches: rowLock('commerce.order') },
  { level: 'L3', rank: 3, matches: rowLock('commerce.parent_pay_link') },
  { level: 'L4', rank: 4, matches: rowLock('apps.application') },
  { level: 'L5', rank: 5, matches: rowLock('commerce.order_item') },
  { level: 'L6', rank: 6, matches: rowLock('commerce.settlement_obligation') },
];

/** ADR-S-T7-23b: the campaign advisory lock is a leaf; no L1 / L2 may follow it. */
export const CAMPAIGN_LEAF: Pick<LockRule, 'level' | 'matches'> = {
  level: 'CAMPAIGN',
  matches: (sql, params) =>
    /pg_advisory_xact_lock\(pg_catalog\.hashtextextended\(\$1, 0\)\)/.test(sql) &&
    (params[0] ?? '').startsWith('commerce.price_campaign:'),
};

/**
 * Levels the driver commits take AFTER the L6 fence of their own obligation (`ports.ts` documents `L4, L5, L6`, the paid commit and
 * `finalizeItem` read the fence first): measured in the SWAP_DELTA paid commit (L4, L5) and the Scenario A refund commit (L5). Harmless
 * under L0, which every commerce transaction holds first, and recorded as a finding; the chain L0 -> L1 -> L2 -> L6 and L3 -> L4 -> L5
 * among themselves stay enforced. Shrink this set, never grow it.
 */
const TAKEN_AFTER_L6: ReadonlySet<string> = new Set(['L3', 'L4', 'L5']);

const canonical = (sql: string): string => sql.toLowerCase().replaceAll('"', '');

interface Acquisition {
  readonly level: string;
  readonly rank: number;
  readonly key: string;
  readonly index: number;
}

/** The lock acquisitions of one transaction, in order. A repeat of the identical statement with identical parameters is not a new lock. */
function acquisitions(tx: TracedTx): Acquisition[] {
  const seen = new Set<string>();
  const out: Acquisition[] = [];
  tx.statements.forEach((st, index) => {
    if (st.prelude) return;
    const sql = canonical(st.sql);
    const key = `${sql}|${st.params.join(',')}`;
    if (seen.has(key)) return;
    const rule = LOCK_RULES.find((r) => r.matches(sql, st.params));
    if (rule !== undefined) {
      seen.add(key);
      out.push({ level: rule.level, rank: rule.rank, key, index });
    } else if (CAMPAIGN_LEAF.matches(sql, st.params)) {
      seen.add(key);
      out.push({ level: CAMPAIGN_LEAF.level, rank: Number.POSITIVE_INFINITY, key, index });
    }
  });
  return out;
}

const describeTx = (tx: TracedTx, i: number): string =>
  `tx #${String(i)} (${tx.cls}${tx.label ? ` ${tx.label}` : ''})`;

/** Lock-order and vendor-under-L0 violations of a trace; empty when it is clean. */
export function structuralViolations(txs: readonly TracedTx[]): string[] {
  const out: string[] = [];
  txs.forEach((tx, i) => {
    const where = describeTx(tx, i);
    if (tx.cls === 'COMMERCE') {
      const prelude = tx.statements[0];
      if (prelude === undefined || !prelude.prelude || !prelude.sql.includes(L0_ACQUIRE_SQL))
        out.push(`${where}: L0 is not taken by the prelude (statement #0)`);
    }
    if (tx.cls === 'COMMERCE' && tx.vendorCalls.length > 0)
      out.push(`${where}: vendor call while L0 is held: ${tx.vendorCalls.join(', ')}`);
    if (tx.cls !== 'COMMERCE') return;
    let highest: Acquisition | undefined;
    let highestBelowL6: Acquisition | undefined;
    let leaf: Acquisition | undefined;
    for (const a of acquisitions(tx)) {
      if (leaf !== undefined && (a.level === 'L1' || a.level === 'L2'))
        out.push(
          `${where}: ${a.level} lock at statement #${String(a.index)} after the campaign leaf lock (statement #${String(leaf.index)})`,
        );
      if (a.level === 'CAMPAIGN') {
        leaf = a;
        continue;
      }
      const before = TAKEN_AFTER_L6.has(a.level) ? highestBelowL6 : highest;
      if (before !== undefined && a.rank < before.rank)
        out.push(
          `${where}: lock order violated: ${a.level} at statement #${String(a.index)} after ${before.level} at statement #${String(before.index)} (order is L0 -> L1 -> L2 -> L6, and L3 -> L4 -> L5 between L2 and L6 where they are taken before the L6 fence)`,
        );
      if (highest === undefined || a.rank > highest.rank) highest = a;
      if (a.level !== 'L6' && (highestBelowL6 === undefined || a.rank > highestBelowL6.rank))
        highestBelowL6 = a;
    }
  });
  return out;
}

// ---- statement budget and N+1 ----------------------------------------------------------------------------------------------------
/** One per-item statement a scenario is allowed to repeat: named by a fragment of its canonical text (lower case, no quotes, `$n` for every parameter). */
export interface GrowthEntry {
  /** A fragment of the canonical statement; it must identify exactly one statement shape. */
  readonly match: string;
  /** Times the statement may repeat per added item. */
  readonly perItem: number;
  /** Why it exists. */
  readonly why: string;
  /** A known N+1 read that a later change removes; listed so it is visible, and so its removal shrinks this table. */
  readonly toBeRemoved?: true;
}

export interface ScenarioBudget {
  /** Upper bound of the statements of any one COMMERCE transaction (prelude included). */
  readonly maxStatementsPerTx: number;
  /** Upper bound of the number of COMMERCE transactions. */
  readonly maxTxs: number;
  /** The only statements whose count may grow with the item count. Empty = no N+1 at all. */
  readonly growth: readonly GrowthEntry[];
}

export const statementCount = (txs: readonly TracedTx[]): number =>
  txs.reduce((n, tx) => n + tx.statements.length, 0);

/** The canonical shape of a statement: parameters numbered alike and parameter lists collapsed, so 2 and 8 placeholders are one shape. */
export function shapeOf(sql: string): string {
  return canonical(sql)
    .replace(/\$\d+/g, '$n')
    .replace(/\$n(?:\s*,\s*\$n)+/g, '$n..')
    .replace(/\(\$n\.\.\)(?:\s*,\s*\(\$n\.\.\))+/g, '($n..)..')
    .replace(/(\([^()]+\))(?: or \1)+/g, '$1 or ..');
}

export function budgetViolations(txs: readonly TracedTx[], budget: ScenarioBudget): string[] {
  const out: string[] = [];
  if (txs.length > budget.maxTxs)
    out.push(`${String(txs.length)} transactions, budget ${String(budget.maxTxs)}`);
  txs.forEach((tx, i) => {
    if (tx.statements.length > budget.maxStatementsPerTx)
      out.push(
        `${describeTx(tx, i)}: ${String(tx.statements.length)} statements, budget ${String(budget.maxStatementsPerTx)}`,
      );
  });
  return out;
}

const tally = (txs: readonly TracedTx[]): Map<string, number> => {
  const m = new Map<string, number>();
  for (const tx of txs)
    for (const st of tx.statements) {
      const shape = shapeOf(st.sql);
      m.set(shape, (m.get(shape) ?? 0) + 1);
    }
  return m;
};

/**
 * The same scenario run with `small.items` and `large.items` items. Every statement shape whose count grew must be named by a growth
 * entry, and an entry may not grow by more than `perItem` per added item: a new per-item statement fails, and so does swapping one
 * growing statement for another.
 */
export function growthViolations(
  small: { readonly items: number; readonly txs: readonly TracedTx[] },
  large: { readonly items: number; readonly txs: readonly TracedTx[] },
  budget: ScenarioBudget,
): string[] {
  const added = large.items - small.items;
  const before = tally(small.txs);
  const grownBy = new Map<GrowthEntry, number>();
  const out: string[] = [];
  for (const [shape, n] of tally(large.txs)) {
    const d = n - (before.get(shape) ?? 0);
    if (d <= 0) continue;
    const entry = budget.growth.find((e) => shape.includes(e.match));
    if (entry === undefined)
      out.push(
        `N+1: +${String(d)} x ${shape.slice(0, 240)}\n    the statement count grows with the items (${String(small.items)} -> ${String(large.items)}) and no growth entry names it`,
      );
    else grownBy.set(entry, (grownBy.get(entry) ?? 0) + d);
  }
  for (const [entry, d] of grownBy)
    if (d > entry.perItem * added)
      out.push(
        `N+1: "${entry.match}" grew by ${String(d)} for ${String(added)} added items, allowed ${String(entry.perItem * added)}`,
      );
  if (large.txs.length > small.txs.length)
    out.push(
      `transaction count grows with the item count: ${String(small.txs.length)} -> ${String(large.txs.length)}`,
    );
  return out;
}

// ---- hand-reviewed baselines -------------------------------------------------------------------------------------------------------
interface BaselineTx {
  readonly cls: string;
  readonly statements: readonly string[];
}
export interface Baseline {
  readonly scenario: string;
  readonly txs: readonly BaselineTx[];
  /** Transactions of any other class that touched a `commerce.*` table inside the scenario: recorded, not judged for lock order. */
  readonly otherMoneyTxs: readonly BaselineTx[];
}

const BASELINE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'sql-trace');

const normalize = (text: string): string =>
  text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, '<ts>');

const renderStatement = (st: TracedStatement, cls: string): string =>
  st.prelude ? `<PRELUDE ${cls}>` : `${String(st.params.length)} | ${normalize(st.sql)}`;

/** A trace as a baseline document: ordered statements per transaction, parameter counts only (never values). */
export function toBaseline(scenario: string, txs: readonly TracedTx[]): Baseline {
  const render = (list: readonly TracedTx[]): BaselineTx[] =>
    list.map((tx) => ({ cls: tx.cls, statements: tx.statements.map((st) => renderStatement(st, tx.cls)) }));
  return {
    scenario,
    txs: render(commerceTxs(txs)),
    otherMoneyTxs: render(otherMoneyTxs(txs)),
  };
}

const key = (tx: BaselineTx): string => JSON.stringify(tx);

const sections = (b: Baseline): ReadonlyArray<readonly [string, readonly BaselineTx[]]> => [
  ['COMMERCE', b.txs],
  ['non-COMMERCE money', b.otherMoneyTxs],
];

/** Differences between a trace and a baseline, naming the scenario; the multiset of transactions is compared, each transaction in order. */
export function baselineViolations(expected: Baseline, actual: Baseline): string[] {
  const out: string[] = [];
  const want = sections(expected);
  const got = sections(actual);
  want.forEach(([section, expectedTxs], at) => {
    const unmatched = [...expectedTxs];
    const extra: BaselineTx[] = [];
    for (const tx of got[at]?.[1] ?? []) {
      const i = unmatched.findIndex((e) => key(e) === key(tx));
      if (i >= 0) unmatched.splice(i, 1);
      else extra.push(tx);
    }
    const sorted = (l: BaselineTx[]) => [...l].sort((a, b) => key(a).localeCompare(key(b)));
    const gone = sorted(unmatched);
    const added = sorted(extra);
    const where = `scenario ${expected.scenario} (${section})`;
    for (let i = 0; i < Math.max(gone.length, added.length); i += 1) {
      const e = gone[i];
      const a = added[i];
      if (e === undefined)
        out.push(
          `${where}: a transaction appeared that the baseline does not have (${String(a?.statements.length)} statements)`,
        );
      else if (a === undefined)
        out.push(`${where}: a baseline transaction is gone (${String(e.statements.length)} statements)`);
      else {
        const first = e.statements.findIndex((st, j) => st !== a.statements[j]);
        const j = first >= 0 ? first : Math.min(e.statements.length, a.statements.length);
        out.push(
          `${where}: a ${e.cls} transaction differs from its baseline at statement #${String(j)}\n    baseline: ${e.statements[j] ?? '(end of transaction)'}\n    actual:   ${a.statements[j] ?? '(end of transaction)'}`,
        );
      }
    }
  });
  return out;
}

const baselinePath = (scenario: string): string => join(BASELINE_DIR, `${scenario}.json`);

export const updatingBaselines = (): boolean => process.env['UPDATE_TRACE_BASELINES'] === '1';

export function readBaseline(scenario: string): Baseline | undefined {
  const path = baselinePath(scenario);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Baseline) : undefined;
}

/** Rewrites the baseline file (`UPDATE_TRACE_BASELINES=1`), one statement per line so a diff reads statement by statement. */
export function writeBaseline(baseline: Baseline): void {
  mkdirSync(BASELINE_DIR, { recursive: true });
  const render = (list: readonly BaselineTx[]): string =>
    list.length === 0
      ? ''
      : `\n${list
          .map(
            (tx) =>
              `    {\n      "cls": ${JSON.stringify(tx.cls)},\n      "statements": [\n${tx.statements.map((st) => `        ${JSON.stringify(st)}`).join(',\n')}\n      ]\n    }`,
          )
          .join(',\n')}\n  `;
  writeFileSync(
    baselinePath(baseline.scenario),
    `{\n  "scenario": ${JSON.stringify(baseline.scenario)},\n  "txs": [${render(baseline.txs)}],\n  "otherMoneyTxs": [${render(baseline.otherMoneyTxs)}]\n}\n`,
  );
}

/** The transactions the guard judges: `commerceTx` (L0) ones. Anything else a scenario's async tail opens is not the guard's business. */
export const commerceTxs = (txs: readonly TracedTx[]): TracedTx[] =>
  txs.filter((tx) => tx.cls === 'COMMERCE');

/** Transactions of any other class that touched a `commerce.*` table: a DEFAULT transaction on money tables is recorded in the baseline, not silently dropped. */
export const otherMoneyTxs = (txs: readonly TracedTx[]): TracedTx[] =>
  txs.filter(
    (tx) =>
      tx.cls !== 'COMMERCE' &&
      tx.statements.some((st) => !st.prelude && canonical(st.sql).includes('commerce.')),
  );
