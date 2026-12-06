// Nightly settlement soak (P19 / P22 / P17-load). Needs the local stack (see README). Not part of CI.
import { spawnSync } from 'node:child_process';

const r = spawnSync(
  'pnpm',
  ['vitest', 'run', '--project', 'it', 'apps/core/test/settlement-soak.it.ts', '--silent=false'],
  { stdio: 'inherit', shell: true, env: { ...process.env, SOAK: '1' } },
);
process.exit(r.status ?? 1);
