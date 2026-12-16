// Structural commerceTx guard (ENG-T8 ADR-S-T8-14): lock order, no vendor call under L0, statement budget / no N+1, hand-reviewed baselines.
//   node scripts/sql-trace.mjs check [--runs N] [--database prometheus_<name>_it]
//                                     runs the guard IT N times (default 1) against apps/core/test/sql-trace/*.json; any red run fails, and so does a skipped, todo or missing test (the vitest
//                                     JSON report is read, not only its exit status). Without --database the guard resets `prometheus_it` as before (CI); with it, ONLY the named scratch database.
//   node scripts/sql-trace.mjs update             rewrites the baselines from one run (refused when CI is set); review `git diff apps/core/test/sql-trace` by hand and name every change
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from './env.mjs';
import { reportProblems, scratchDatabaseProblem } from './sql-trace-report.mjs';

const GUARD = [
  'apps/core/test/commerce-tx-guard.it.ts',
  'apps/core/test/commerce-tx-guard-vat.it.ts',
  'apps/core/test/commerce-tx-guard-campaign.it.ts',
  'apps/core/test/commerce-tx-guard-ops.it.ts',
];
const UNIT = ['apps/core/test/commerce-tx-guard.test.ts'];

function vitest(project, files, env = {}) {
  return spawnSync('pnpm', ['exec', 'vitest', 'run', '--project', project, ...files], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, ...env },
  }).status;
}

/** One checked run: vitest with a JSON report, then the report's own verdict (a skipped test is not green). */
function checkedRun(project, files, label, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sql-trace-'));
  const outputFile = join(dir, 'report.json');
  try {
    const status = spawnSync(
      'pnpm',
      [
        'exec',
        'vitest',
        'run',
        '--project',
        project,
        '--reporter=default',
        '--reporter=json',
        `--outputFile.json=${outputFile}`,
        ...files,
      ],
      { cwd: REPO_ROOT, stdio: 'inherit', shell: true, env: { ...process.env, ...env } },
    ).status;
    if (status !== 0) return false;
    let report;
    try {
      report = JSON.parse(readFileSync(outputFile, 'utf8'));
    } catch (error) {
      console.error(
        `${label}: the vitest report could not be read (${error instanceof Error ? error.message : String(error)})`,
      );
      return false;
    }
    const problems = reportProblems(report, files);
    for (const problem of problems) console.error(`${label}: ${problem}`);
    return problems.length === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === 'update') {
  if ((process.env.CI ?? '') !== '' && process.env.CI !== 'false' && process.env.CI !== '0') {
    console.error(
      'sql-trace update is refused in CI: baselines are rewritten locally and every diff is reviewed by hand',
    );
    process.exit(2);
  }
  process.exit(vitest('it', GUARD, { UPDATE_TRACE_BASELINES: '1' }) ?? 1);
} else if (mode === 'check') {
  const i = rest.indexOf('--runs');
  const runs = i >= 0 ? Number(rest[i + 1]) : 1;
  if (!Number.isInteger(runs) || runs < 1) {
    console.error('--runs needs a positive integer');
    process.exit(2);
  }
  const d = rest.indexOf('--database');
  const env = {};
  if (d >= 0) {
    const name = rest[d + 1] ?? '';
    const problem = scratchDatabaseProblem(name);
    if (problem !== undefined) {
      console.error(`--database: ${problem}`);
      process.exit(2);
    }
    env.PG_DATABASE = name;
    console.log(`commerce-tx guard: scratch database ${name} (prometheus_it is not touched)`);
  }
  if (!checkedRun('unit', UNIT, 'commerce-tx guard (unit controls)')) process.exit(1);
  for (let n = 1; n <= runs; n += 1) {
    console.log(`commerce-tx guard: run ${n}/${runs}`);
    if (!checkedRun('it', GUARD, `commerce-tx guard run ${n}/${runs}`, env)) {
      console.error(`commerce-tx guard RED on run ${n}/${runs}`);
      process.exit(1);
    }
  }
  console.log(`commerce-tx guard: ${runs} consecutive green run(s)`);
} else {
  console.error(
    'usage: node scripts/sql-trace.mjs <check [--runs N] [--database prometheus_<name>_it]|update>',
  );
  process.exit(2);
}
