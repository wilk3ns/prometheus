// Structural commerceTx guard (ENG-T8 ADR-S-T8-14): lock order, no vendor call under L0, statement budget / no N+1, hand-reviewed baselines.
//   node scripts/sql-trace.mjs check [--runs N]   runs the guard IT N times (default 1) against apps/core/test/sql-trace/*.json; any red run fails
//   node scripts/sql-trace.mjs update             rewrites the baselines from one run (refused when CI is set); review `git diff apps/core/test/sql-trace` by hand and name every change
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from './env.mjs';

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
  if (vitest('unit', UNIT) !== 0) process.exit(1);
  for (let n = 1; n <= runs; n += 1) {
    console.log(`commerce-tx guard: run ${n}/${runs}`);
    if (vitest('it', GUARD) !== 0) {
      console.error(`commerce-tx guard RED on run ${n}/${runs}`);
      process.exit(1);
    }
  }
  console.log(`commerce-tx guard: ${runs} consecutive green run(s)`);
} else {
  console.error('usage: node scripts/sql-trace.mjs <check [--runs N]|update>');
  process.exit(2);
}
