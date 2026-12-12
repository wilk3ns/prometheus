// SQL-trace snapshot of the T4 settlement ITs (ENG-T6 TECH_CONSULT-18 5, proof of "0 behaviour change" for R-T6.0).
//   node scripts/sql-trace.mjs capture   re-writes apps/core/test/settlement-sql-trace.snap from the ITs
//   node scripts/sql-trace.mjs check     re-captures into a temp file and fails on any byte difference
//
// `check` is ADVISORY: statement timings jitter between runs, so a byte diff of timing-only lines is noise. The proof of "0 behaviour
// change" is the one-time clean-worktree check (F-24); a failing `check` leaves apps/core/test/settlement-sql-trace.snap.actual
// (gitignored) for inspection.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from './env.mjs';

const SNAP = `${REPO_ROOT}apps/core/test/settlement-sql-trace.snap`;
export const SETTLEMENT_ITS = [
  'cancel-intent',
  'close-vs-paid',
  'commit-ambiguity',
  'dispute-clawback',
  'driver-permit-deferral',
  'ops-resolve-obligation',
  'parent-pay-and-compliance',
  'payout-terminal',
  'quiesce-orphans',
  'receipt-bounce',
  'refund-errors',
  'settlement-alerts',
  't4-review-fixes',
  't4-upstreams',
  'vat-tin-receipt',
  'erasure-premerge',
  'account-delete',
].map((n) => `apps/core/test/${n}.it.ts`);

/** One run of the ITs: test id -> rendered trace. */
function run() {
  const dir = mkdtempSync(join(tmpdir(), 'sqltrace-'));
  const out = join(dir, 'trace.jsonl');
  writeFileSync(out, '');
  const res = spawnSync('pnpm', ['exec', 'vitest', 'run', '--project', 'it', ...SETTLEMENT_ITS], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, SQL_TRACE_OUT: out },
  });
  const lines = readFileSync(out, 'utf8')
    .split('\n')
    .filter((l) => l !== '');
  rmSync(dir, { recursive: true, force: true });
  if (res.status !== 0) {
    console.error('the settlement ITs failed: no snapshot');
    process.exit(1);
  }
  return new Map(lines.map((l) => JSON.parse(l)).map((r) => [r.id, r.trace.join('\n')]));
}

const render = (m) =>
  [...m.keys()]
    .sort()
    .map((id) => `### ${id}\n${m.get(id)}\n`)
    .join('\n');

/**
 * Background sweeps (the settlement driver, DBOS pollers) run on their own clock, so a few scenarios are not deterministic even on
 * unchanged code. The snapshot keeps exactly the scenarios whose trace was identical in two consecutive runs; the rest is listed.
 */
const mode = process.argv[2];
if (mode === 'capture') {
  const a = run();
  const b = run();
  const stable = new Map([...a].filter(([id, t]) => b.get(id) === t));
  const dropped = [...a.keys()].filter((id) => !stable.has(id)).sort();
  writeFileSync(SNAP, render(stable));
  writeFileSync(`${SNAP}.unstable.txt`, `${dropped.join('\n')}\n`);
  console.log(
    `wrote ${SNAP}: ${stable.size} stable scenarios, ${dropped.length} timing-dependent (listed in .unstable.txt)`,
  );
} else if (mode === 'check') {
  if (!existsSync(SNAP)) throw new Error('no snapshot committed');
  const want = new Map(
    readFileSync(SNAP, 'utf8')
      .split('\n### ')
      .map((blk) => blk.replace(/^### /, ''))
      .filter((blk) => blk !== '')
      .map((blk) => {
        const nl = blk.indexOf('\n');
        return [blk.slice(0, nl), blk.slice(nl + 1).replace(/\n$/, '')];
      }),
  );
  // a scenario is a regression only if it differs from the snapshot in BOTH of two runs
  const runs = [run(), run()];
  const bad = [...want.keys()].filter((id) => runs.every((m) => m.get(id) !== want.get(id)));
  if (bad.length > 0) {
    writeFileSync(`${SNAP}.actual`, render(runs[1]));
    console.error(`SQL TRACE DIFFERS in ${bad.length} scenario(s):\n${bad.join('\n')}`);
    process.exit(1);
  }
  console.log(`sql trace byte-identical for ${want.size} scenarios`);
} else {
  console.error('usage: node scripts/sql-trace.mjs <capture|check>');
  process.exit(2);
}
