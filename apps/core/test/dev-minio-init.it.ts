import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [ENG-T8 R4-pre 2][guardrails: docs/06 secrets handling] the dev stack's `minio-init` one-shot hands the generated MinIO keys to `mc`. `drawToken` draws base64url, so a key may begin with `-`; `mc` reads
 * such an ARGUMENT as a flag ("flag provided but not defined") and the stack does not start. The command of `deploy/compose/compose.yaml` itself is run, in one throwaway container of the pinned image
 * (a server and the script, no network, no volume), with keys that begin with `-`.
 */
const COMPOSE = readFileSync(
  fileURLToPath(new URL('../../../deploy/compose/compose.yaml', import.meta.url)),
  'utf8',
).replaceAll('\r\n', '\n');

const image = (): string => {
  const found = /image: &minio-image (\S+)/.exec(COMPOSE)?.[1];
  if (found === undefined) throw new Error('compose.yaml has no &minio-image');
  return found;
};

/** The folded `command` block of `minio-init` as Compose hands it to bash: `$$` is one `$`. */
const initScript = (): string => {
  const service = /\n {2}minio-init:\n([\s\S]*?)\n {4}restart:/.exec(COMPOSE)?.[1] ?? '';
  const block = /\n {4}command:\n {6}- >\n([\s\S]*)$/.exec(service)?.[1];
  if (block === undefined) throw new Error('minio-init has no folded command block');
  return block
    .split('\n')
    .map((line) => line.trim())
    .join(' ')
    .replaceAll('$$', '$')
    .replaceAll('http://minio:9000', 'http://127.0.0.1:9000');
};

/** The defect's form: the same commands with the keys as positional arguments again. */
const asArguments = (script: string): string => {
  const rewritten = script
    .replace(
      /printf '%s\\n%s\\n' "\$MINIO_ROOT_USER" "\$MINIO_ROOT_PASSWORD" \| (mc alias set local \S+)/,
      '$1 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD"',
    )
    .replace(
      /printf '%s\\n' "\$S3_APP_SECRET" \| (mc admin user add local "\$S3_APP_USER")/,
      '$1 "$S3_APP_SECRET"',
    );
  if (rewritten === script) throw new Error('the control rewrote nothing');
  return rewritten;
};

/** 32 random bytes in base64url (the generator's alphabet and length), made to begin with `-`; assembled at run time. */
const dashKey = (): string => `-${randomBytes(32).toString('base64url').slice(1)}`;

interface Run {
  readonly code: number | null;
  readonly output: string;
}

const APP_USER = 'minio-dev';

function runInit(script: string): Run {
  const name = `prometheus-r4pre-minio-${randomUUID().slice(0, 8)}`;
  // the server, the wait for it, the script under test, and a read-back with the application key on standard input
  const harness = [
    'minio server /tmp/data >/tmp/server.log 2>&1 &',
    'for i in $(seq 1 300); do mc ready local >/dev/null 2>&1 && break; sleep 0.1; done',
    `( ${script} ) || exit 10`,
    `printf '%s\\n%s\\n' "$S3_APP_USER" "$S3_APP_SECRET" | mc alias set app http://127.0.0.1:9000 >/dev/null || exit 11`,
    'mc ls app/clean-vault >/dev/null || exit 12',
    'echo APP_KEY_ACCEPTED',
  ].join('\n');
  try {
    const run = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--name',
        name,
        '--network',
        'none',
        // the values travel in this process's environment, so none is in the arguments of `docker`
        ...['MINIO_ROOT_USER', 'MINIO_ROOT_PASSWORD', 'S3_APP_USER', 'S3_APP_SECRET'].flatMap((key) => [
          '-e',
          key,
        ]),
        '--entrypoint',
        '/usr/bin/bash',
        image(),
        '-c',
        harness,
      ],
      {
        encoding: 'utf8',
        timeout: 90_000,
        env: {
          ...process.env,
          MINIO_ROOT_USER: `root-${randomBytes(6).toString('hex')}`,
          MINIO_ROOT_PASSWORD: dashKey(),
          S3_APP_USER: APP_USER,
          S3_APP_SECRET: dashKey(),
        },
      },
    );
    return { code: run.status, output: `${run.stdout}\n${run.stderr}` };
  } finally {
    spawnSync('docker', ['rm', '-f', name], { encoding: 'utf8' });
  }
}

describe('[T8-R4-pre] dev minio-init takes keys that begin with "-"', () => {
  it('the compose command makes the application user, whose key then reads the vault bucket', () => {
    const run = runInit(initScript());
    expect(run.code, run.output).toBe(0);
    expect(run.output).toContain('APP_KEY_ACCEPTED');
  }, 120_000);

  it('FAILING CONTROL: with the keys as arguments `mc` reads them as flags and the one-shot fails', () => {
    const run = runInit(asArguments(initScript()));
    expect(run.code, run.output).toBe(10);
    expect(run.output).toContain('flag provided but not defined');
  }, 120_000);
});
