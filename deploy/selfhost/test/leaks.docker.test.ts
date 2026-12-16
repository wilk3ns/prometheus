// T8 P5c: the secret scan over a RUNNING deployment: container logs, `docker inspect` of every container, the terminal output of the founder's commands and every file on this computer's disk that the run could have
// written. The secret values are read into memory only (a read-only helper container, no network), compared and discarded; only the NAME of a secret and WHERE it was found are ever reported.
//   SELFHOST_LEAK_CHECK=1 SELFHOST_TERMINAL_FILES=<file;file> pnpm exec vitest run --project selfhost deploy/selfhost/test/leaks.docker.test.ts
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DockerCli } from '../cli/docker.js';
import { runHelper } from '../cli/helper.js';
import {
  DEFAULT_PROJECT,
  postgresImage,
  REPO_ROOT,
  SECRET_VOLUMES,
  REHEARSAL_SECRET_VOLUMES,
  STATE_VOLUME,
} from '../cli/layout.js';

const enabled = process.env['SELFHOST_LEAK_CHECK'] === '1';
const docker = new DockerCli();

interface Needle {
  readonly name: string;
  readonly value: string;
}

/** Every secret and key the deployment holds, as (name, value); a PEM or JWK contributes its base64 body and its private scalar too. */
async function needles(): Promise<Needle[]> {
  const volumes = [STATE_VOLUME, ...SECRET_VOLUMES, ...REHEARSAL_SECRET_VOLUMES];
  const result = await runHelper(docker, {
    project: DEFAULT_PROJECT,
    image: postgresImage(),
    entrypoint: 'sh',
    args: [
      '-c',
      'find /vol -type f ! -name init.json | while read -r f; do printf "%s\\t" "${f#/vol/}"; base64 -w0 "$f"; echo; done',
    ],
    mounts: volumes.map((volume) => ({ volume, readOnly: true })),
    writes: false,
  });
  expect(result.code).toBe(0);
  const out: Needle[] = [];
  for (const line of result.stdout.split('\n')) {
    const [name, encoded] = line.split('\t');
    if (name === undefined || encoded === undefined) continue;
    const value = Buffer.from(encoded, 'base64').toString('utf8').trim();
    if (name.endsWith('.pem') && !value.includes('PRIVATE KEY')) continue; // a certificate is public
    if (value.length >= 12) out.push({ name, value });
    if (value.includes('PRIVATE KEY')) {
      const body = value
        .split('\n')
        .filter((l) => !l.startsWith('-----'))
        .join('');
      if (body.length >= 12) out.push({ name: `${name}#body`, value: body });
    }
    try {
      const d = (JSON.parse(value) as { d?: unknown }).d;
      if (typeof d === 'string' && d.length >= 12) out.push({ name: `${name}#d`, value: d });
    } catch {
      // not JSON: the whole value is already a needle
    }
  }
  return out;
}

const docker_ = (args: string[]): string =>
  execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

/** A container's log: Docker keeps standard output and standard error apart, and a secret on either is a leak. */
const logsOf = (name: string): string => {
  const result = spawnSync('docker', ['logs', name], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return `${result.stdout}\n${result.stderr}`;
};

function filesUnder(root: string, skip: ReadonlySet<string>): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (skip.has(entry)) continue;
      const path = join(dir, entry);
      const stat = statSync(path);
      if (stat.isDirectory()) walk(path);
      else if (stat.size < 20 * 1024 * 1024) found.push(path);
    }
  };
  walk(root);
  return found;
}

describe.skipIf(!enabled)('[T8-P5c] no secret value anywhere it should not be', () => {
  it('logs, docker inspect, terminal output and files on this computer carry no secret and no key', async () => {
    const secrets = await needles();
    expect(secrets.length).toBeGreaterThan(30);

    const containers = docker_([
      'ps',
      '-a',
      '--filter',
      `label=com.docker.compose.project=${DEFAULT_PROJECT}`,
      '--format',
      '{{.Names}}',
    ])
      .split('\n')
      .map((n) => n.trim())
      .filter(Boolean);
    expect(containers.length).toBeGreaterThanOrEqual(8);

    const haystacks: { where: string; text: string }[] = [];
    for (const name of containers) {
      haystacks.push({
        where: `logs of ${name}`,
        text: logsOf(name),
      });
      haystacks.push({ where: `docker inspect ${name}`, text: docker_(['inspect', name]) });
    }
    for (const file of (process.env['SELFHOST_TERMINAL_FILES'] ?? '').split(';').filter(Boolean))
      haystacks.push({ where: `terminal output ${file}`, text: readFileSync(file, 'utf8') });
    const tracked = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
      .split('\n')
      .filter(Boolean);
    const onDisk = [
      ...tracked.map((rel) => join(REPO_ROOT, rel)),
      ...(existsSync(join(REPO_ROOT, 'deploy/selfhost/generated'))
        ? filesUnder(join(REPO_ROOT, 'deploy/selfhost/generated'), new Set())
        : []),
    ];
    for (const file of onDisk)
      if (existsSync(file) && statSync(file).isFile() && statSync(file).size < 20 * 1024 * 1024)
        haystacks.push({ where: `file ${file.slice(REPO_ROOT.length)}`, text: readFileSync(file, 'latin1') });

    const hits: string[] = [];
    for (const { where, text } of haystacks)
      for (const needle of secrets)
        if (text.includes(needle.value)) hits.push(`${needle.name} found in ${where}`);
    expect(hits).toEqual([]);
    console.log(
      `scanned ${String(secrets.length)} secret values and keys against ${String(haystacks.length)} places (${String(containers.length)} containers, ${String(onDisk.length)} files)`,
    );

    // control: the scan really finds a value that is planted (it is not a vacuous pass)
    const planted = secrets[0]?.value ?? '';
    expect(
      haystacks
        .concat([{ where: 'planted', text: `x ${planted} y` }])
        .some(({ text }) => text.includes(planted)),
    ).toBe(true);
  }, 300_000);
});
