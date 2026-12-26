#!/usr/bin/env node
/**
 * `pnpm tofu:check` (ADR-S-T8-09): the offline gate of `deploy/tofu`. In this order, stopping at the first failure:
 *   1. the policy and env-contract tests (no Docker, no OpenTofu: they run even where neither is installed);
 *   2. `tofu fmt -check -recursive`, `tofu init -backend=false`, `tofu validate`, in a container with NO network and the sources mounted read-only;
 *   3. there too, `tofu test`: the whole configuration planned against mocked providers, so the real providers check every argument and API body and every expression is evaluated.
 * The image is built once (its tag is the hash of what goes into it); only that build downloads. No cloud account, no credential and no state are involved: none of it proves that a
 * cloud would accept the plan.
 *
 * `--policy-only` runs step 1 alone. Exit 0: everything passed. Exit 1: a check failed, or steps 2 and 3 could not run (it is never skipped silently).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const TOFU = fileURLToPath(new URL('..', import.meta.url));
const DEPLOY = fileURLToPath(new URL('../..', import.meta.url));
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const IMAGE_INPUTS = [
  'check/Dockerfile',
  'check/tofu.rc',
  'envs/prod/versions.tf',
  'envs/prod/.terraform.lock.hcl',
];

function run(title, command, args, cwd = ROOT) {
  console.log(`tofu:check: ${title}`);
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.status === 0) return;
  console.error(`tofu:check FAILED: ${title}${result.error ? ` (${result.error.message})` : ''}`);
  process.exit(1);
}

const inputs = createHash('sha256');
for (const file of IMAGE_INPUTS)
  inputs.update(readFileSync(`${TOFU}/${file}`, 'utf8').replaceAll('\r\n', '\n'));
const image = `prometheus/tofu-check:${inputs.digest('hex').slice(0, 12)}`;

const inContainer = (title, script) =>
  run(title, 'docker', [
    ...[
      'run',
      '--rm',
      '--network',
      'none',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
    ],
    ...[
      '--tmpfs',
      '/tmp:mode=1777',
      '--mount',
      `type=bind,source=${DEPLOY},target=/deploy,readonly`,
      '--workdir',
      '/deploy/tofu',
    ],
    ...[image, 'sh', '-ec', script],
  ]);

run('policy and env contract', process.execPath, [
  ...['--conditions=@prometheus/source', '--import', 'tsx', '--test'],
  ...['deploy/tofu/policy.test.mjs', 'deploy/tofu/env-contract.test.mjs'],
]);
if (!process.argv.includes('--policy-only')) {
  if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status !== 0)
    run('build the checker (downloads OpenTofu and three providers)', 'docker', [
      ...['build', '--file', `${TOFU}/check/Dockerfile`, '--tag', image, TOFU],
    ]);
  inContainer('tofu fmt -check -recursive', 'tofu fmt -check -recursive -diff');
  const init =
    'cd envs/prod; tofu init -backend=false -lockfile=readonly -no-color >/tmp/init.log || { cat /tmp/init.log; exit 1; }';
  inContainer('tofu init -backend=false, tofu validate', `${init}; tofu validate -no-color`);
  inContainer('tofu test (the whole plan against mocked providers)', `${init}; tofu test -no-color`);
}
console.log('tofu:check: passed');
