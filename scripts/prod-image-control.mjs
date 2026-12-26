#!/usr/bin/env node
/**
 * `pnpm prod-image-check:control` (R1 early read M-10): builds the bad image (`deploy/images/test/bad.Dockerfile`, one deliberate violation per RULE) and demands that `prod-image-check` reports
 * EVERY rule of each scope by its id. The tag is `PROD_IMAGE_CONTROL_TAG` (default `prometheus/probe-bad-image:local`); the check's containers use `PROD_IMAGE_CHECK_PREFIX`.
 * Exit 0 only when every step failed the way it must; any other exit code is the failing step's.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rulesOfScope } from './prod-image-rules.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TAG = process.env.PROD_IMAGE_CONTROL_TAG ?? 'prometheus/probe-bad-image:local';
const run = (command, args) => {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error(`prod-image-control: ${command} ${args.join(' ')} exited with ${String(result.status)}`);
    process.exit(result.status ?? 1);
  }
};
const check = (...args) => run(process.execPath, ['scripts/prod-image-check.mjs', TAG, ...args]);

run('docker', ['build', '-q', '-f', 'deploy/images/test/bad.Dockerfile', '-t', TAG, 'deploy/images/test']);
check(
  '--role',
  'core',
  '--all-rules',
  '--expect-path',
  'srv/dist/public/leak.js,srv/dist/app/assets/leak.js',
);
check(
  '--role',
  'edge',
  '--rules',
  rulesOfScope('edge').join(','),
  '--expect-path',
  'com.prometheus.edge.caddy.digest,usr/bin/caddy',
);
check(
  '--role',
  'web-ssr',
  '--edge-image',
  TAG,
  '--rules',
  rulesOfScope('web-ssr').join(','),
  '--expect-path',
  'app/web/client/index.html,com.prometheus.web-build',
);
