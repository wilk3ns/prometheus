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
 *  1. lock order, of the COMMERCE transactions AND of the other transactions that touched money tables (the ones that hold no L0, and so the only ones that can really deadlock). The order is
 *     L0 -> L1 -> L2 -> L3 -> {L4 -> L5 | L6} (architect ruling 2026-12-16): under L0 a driver commit may take L4 / L5 after its own L6 fence, in the scenarios of
 *     {@link LOCK_ORDER_EXEMPTIONS} only; outside L0 L6 is never taken while L4 / L5 are held. No L1 / L2 after the campaign leaf lock (ADR-S-T7-23b section 2.2). Rows of one level are locked in ascending id order (ENG-T8 P10);
 *     one connection per transaction attempt (a query on a second connection bypassed the transaction handle);
 *  2. no vendor call while L0 is held (the `assertNoL0` markers, kept even when the caller swallows the error);
 *  3. a declared statement budget per scenario, and no growth of the statement count with the item count (no N+1) between two runs of the same scenario;
 *  4. the ordered statements of every transaction, and the multiset of transactions, equal a hand-reviewed baseline (`test/sql-trace/<scenario>.json`).
 */

// ---- the declared lock table: THE one place that knows what a lock statement looks like --------------------------------------------
// Matched against the statement lower-cased with identifier quotes removed. Core statements stay byte-identical (A1 H-8: `directRowLocks`): L1 and L2 are still
// the `FOR NO KEY UPDATE` / `FOR UPDATE` statements the core sends. They do NOT move behind SQL functions for the core. The ops-api login holds no UPDATE right, so the
// ops-plane adapters lock the same two rows through the `commerce.api_lock_applicant` / `commerce.api_lock_order` definers (0034), and those two statements get rules
// ADDED next to the direct ones (never replacing them). L6 has no definer statement: the obligation is locked inside `api_unlock_dispute_swap` / `api_resolve_obligation`.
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
  // the ops-plane definer forms of L1 / L2 (ENG-T8 P2, `definerRowLocks`): the same lock, taken by `commerce.api_lock_*` as the migrator
  { level: 'L1', rank: 1, matches: (sql) => /^\s*select commerce\.api_lock_applicant\(/.test(sql) },
  { level: 'L2', rank: 2, matches: (sql) => /^\s*select commerce\.api_lock_order\(/.test(sql) },
];

/**
 * Locks the order check deliberately does NOT model, each with the reason. A statement of these kinds is never an acquisition (the implicit write lock is NOT among them: see IMPLICIT_WRITE_LEVELS) (it neither raises nor satisfies a rank); the baselines still pin
 * every one of them statement by statement, so a new or moved one is a reviewed baseline diff, not silent. One synthetic unit test per entry (`commerce-tx-guard.test.ts`).
 */
/**
 * The implicit row lock of a write (reviewer P2 M-9): an UPDATE / DELETE of a ranked table locks the rows it writes. Under L0 (COMMERCE) every writer already holds the explicit lock, and the
 * baselines pin the order. Outside L0 (DEFAULT-class transactions, the only ones that can deadlock) a bare write is an acquisition of its table's level UNLESS the same level was already
 * acquired earlier in the transaction (the row was locked first), so a DEFAULT transaction that writes an obligation and then locks an application is the AB-BA it is.
 */
export const IMPLICIT_WRITE_LEVELS: readonly {
  readonly level: string;
  readonly rank: number;
  readonly table: string;
}[] = [
  { level: 'L1', rank: 1, table: 'identity.applicant' },
  { level: 'L2', rank: 2, table: 'commerce.order' },
  { level: 'L3', rank: 3, table: 'commerce.parent_pay_link' },
  { level: 'L4', rank: 4, table: 'apps.application' },
  { level: 'L5', rank: 5, table: 'commerce.order_item' },
  { level: 'L6', rank: 6, table: 'commerce.settlement_obligation' },
];

export function implicitWriteLevel(sql: string): (typeof IMPLICIT_WRITE_LEVELS)[number] | undefined {
  return IMPLICIT_WRITE_LEVELS.find((l) =>
    new RegExp(`^\\s*(update|delete from)\\s+${l.table.replace('.', '\\.')}(?![\\w])`).test(sql),
  );
}

export const OUT_OF_SCOPE_LOCKS: readonly {
  readonly id: string;
  readonly reason: string;
  readonly matches: (sql: string) => boolean;
}[] = [
  {
    id: 'L8_CREDIT_HEAD',
    reason:
      'the credit head is locked inside the `commerce.credit_transition*` definers, after L6 by the ratified order, and by the head function the caller only names; the owners (L1) are what the M-12 tracer checks',
    matches: (sql) => /\bfrom commerce\.credit_head\b[^;]*\bfor (no key )?update\b/.test(sql),
  },
  {
    id: 'L9_PAYOUT',
    reason:
      'the payout row (`commerce.cac_payout`) is a leaf after every other level and nothing is acquired while it is held; its CAS statement is pinned by the baseline of the scenario that writes it',
    matches: (sql) => /\bfrom commerce\.cac_payout\b[^;]*\bfor (no key )?update\b/.test(sql),
  },
  {
    id: 'FOR_UPDATE_OF_JOIN',
    reason:
      'a `FOR UPDATE OF t, o SKIP LOCKED` claim (the timer drive: `apps.due_timer` joined to `commerce.order`) takes its rows in one statement, SKIP LOCKED never waits so it cannot join a deadlock, and it is the first statement after L0; the baselines pin it',
    matches: (sql) => /\bfor (no key )?update of\b/.test(sql),
  },
];

/** The id of the out-of-scope kind a statement is, or `undefined`. A statement that IS a modelled lock is never out of scope. */
export function outOfScopeLock(sqlText: string): string | undefined {
  const sql = canonical(sqlText);
  if (LOCK_RULES.some((r) => r.matches(sql, []))) return undefined;
  return OUT_OF_SCOPE_LOCKS.find((o) => o.matches(sql))?.id;
}

/** ADR-S-T7-23b: the campaign advisory lock is a leaf; no L1 / L2 may follow it. */
export const CAMPAIGN_LEAF: Pick<LockRule, 'level' | 'matches'> = {
  level: 'CAMPAIGN',
  matches: (sql, params) =>
    /pg_advisory_xact_lock\(pg_catalog\.hashtextextended\(\$1, 0\)\)/.test(sql) &&
    (params[0] ?? '').startsWith('commerce.price_campaign:'),
};

/**
 * The one measured exception to the canonical order (architect ruling 2026-12-16): a driver commit takes L4 / L5 AFTER the L6 fence of
 * its own obligation. Safe only because every COMMERCE transaction holds L0 first; removing L0 would make it an AB-BA. Exactly L4 and L5
 * (no baseline has L3 after L6), and only in the scenarios that measured it: the SWAP_DELTA paid commit (L4, L5) and the Scenario A refund
 * commit (L5). Shrink these, never grow them; a unit test pins them.
 */
export const LOCK_ORDER_EXEMPTIONS = {
  levelsAfterL6: ['L4', 'L5'],
  scenarios: ['swap-delta', 'scenario-a-card-refund'],
} as const;

const canonical = (sql: string): string => sql.toLowerCase().replaceAll('"', '');

interface Acquisition {
  readonly level: string;
  readonly rank: number;
  readonly key: string;
  readonly index: number;
  /** The row of a single-row lock statement (its one uuid parameter); undefined for a lock of several rows, an implicit write or the campaign leaf. */
  readonly id?: string;
}

const UUID_PARAM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lockedRow = (params: readonly string[]): { id?: string } => {
  const [only, ...rest] = params;
  return only !== undefined && rest.length === 0 && UUID_PARAM.test(only) ? { id: only.toLowerCase() } : {};
};

/** The lock acquisitions of one transaction, in order. A repeat of the identical statement with identical parameters is not a new lock. */
function acquisitions(tx: TracedTx, withImplicit: boolean): Acquisition[] {
  const seen = new Set<string>();
  const levels = new Set<string>();
  const out: Acquisition[] = [];
  tx.statements.forEach((st, index) => {
    if (st.prelude) return;
    const sql = canonical(st.sql);
    const key = `${sql}|${st.params.join(',')}`;
    if (seen.has(key)) return;
    const rule = LOCK_RULES.find((r) => r.matches(sql, st.params));
    if (rule !== undefined) {
      seen.add(key);
      levels.add(rule.level);
      out.push({ level: rule.level, rank: rule.rank, key, index, ...lockedRow(st.params) });
    } else if (withImplicit && implicitWriteLevel(sql) !== undefined) {
      const w = implicitWriteLevel(sql);
      if (w !== undefined && !levels.has(w.level)) {
        seen.add(key);
        levels.add(w.level);
        out.push({ level: w.level, rank: w.rank, key, index });
      }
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
export function structuralViolations(txs: readonly TracedTx[], scenario?: string): string[] {
  const out: string[] = [];
  const exemptScenario =
    scenario !== undefined && (LOCK_ORDER_EXEMPTIONS.scenarios as readonly string[]).includes(scenario);
  txs.forEach((tx, i) => {
    const where = describeTx(tx, i);
    const underL0 = tx.cls === 'COMMERCE';
    if (tx.connections > 1)
      out.push(
        `${where}: statements went out on ${String(tx.connections)} connections: a query inside the unit of work bypassed the transaction handle`,
      );
    if (underL0) {
      const prelude = tx.statements[0];
      if (prelude === undefined || !prelude.prelude || !prelude.sql.includes(L0_ACQUIRE_SQL))
        out.push(`${where}: L0 is not taken by the prelude (statement #0)`);
      if (tx.vendorCalls.length > 0)
        out.push(`${where}: vendor call while L0 is held: ${tx.vendorCalls.join(', ')}`);
    }
    let highest: Acquisition | undefined;
    let highestBelowL6: Acquisition | undefined;
    let leaf: Acquisition | undefined;
    let l4l5: Acquisition | undefined;
    const held = new Map<string, Acquisition & { id: string }>();
    const rows = new Set<string>();
    for (const a of acquisitions(tx, !underL0)) {
      // rows of ONE level are locked in ascending id order, or two transactions taking the same two rows deadlock; a row already held is no new acquisition
      if (a.id !== undefined && !rows.has(`${a.level}|${a.id}`)) {
        rows.add(`${a.level}|${a.id}`);
        const highestRow = held.get(a.level);
        if (highestRow !== undefined && a.id < highestRow.id)
          out.push(
            `${where}: ${a.level} row locks out of id order: statement #${String(a.index)} locks a lower id after statement #${String(highestRow.index)}`,
          );
        else held.set(a.level, { ...a, id: a.id });
      }
      if (leaf !== undefined && (a.level === 'L1' || a.level === 'L2'))
        out.push(
          `${where}: ${a.level} lock at statement #${String(a.index)} after the campaign leaf lock (statement #${String(leaf.index)})`,
        );
      if (a.level === 'CAMPAIGN') {
        leaf = a;
        continue;
      }
      if (!underL0 && a.level === 'L6' && l4l5 !== undefined)
        out.push(
          `${where}: L6 at statement #${String(a.index)} taken while holding ${l4l5.level} (statement #${String(l4l5.index)}) outside L0: an AB-BA with the L6 -> ${l4l5.level} commits`,
        );
      const exempt =
        underL0 &&
        exemptScenario &&
        (LOCK_ORDER_EXEMPTIONS.levelsAfterL6 as readonly string[]).includes(a.level);
      const before = exempt ? highestBelowL6 : highest;
      if (before !== undefined && a.rank < before.rank)
        out.push(
          `${where}: lock order violated: ${a.level} at statement #${String(a.index)} after ${before.level} at statement #${String(before.index)} (order is L0 -> L1 -> L2 -> L3 -> L4 -> L5 | L6; L4 / L5 after the L6 fence only in ${LOCK_ORDER_EXEMPTIONS.scenarios.join(', ')})`,
        );
      if (highest === undefined || a.rank > highest.rank) highest = a;
      if (a.level !== 'L6' && (highestBelowL6 === undefined || a.rank > highestBelowL6.rank))
        highestBelowL6 = a;
      if (a.level === 'L4' || a.level === 'L5') l4l5 ??= a;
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

/** Baselines are rewritten by a person who then reads the diff: never in CI, where nobody reads it (reviewer R3 M-1). */
export class BaselineUpdateInCiError extends Error {
  override readonly name = 'BaselineUpdateInCiError';
  constructor() {
    super(
      'UPDATE_TRACE_BASELINES=1 is refused in CI: baselines are rewritten locally and every diff is reviewed by hand',
    );
  }
}

export const inCi = (env: Readonly<Record<string, string | undefined>>): boolean => {
  const ci = env['CI'] ?? '';
  const flagged = ci !== '' && ci !== 'false' && ci !== '0';
  return flagged || (env['GITHUB_ACTIONS'] ?? '') !== '';
};

export function updatingBaselines(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  if (env['UPDATE_TRACE_BASELINES'] !== '1') return false;
  if (inCi(env)) throw new BaselineUpdateInCiError();
  return true;
}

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
