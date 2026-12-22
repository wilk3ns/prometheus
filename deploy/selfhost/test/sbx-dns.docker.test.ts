// T8 P6-4 (ADR-S-T8-05): the doc-sandbox parses hostile files. As the stack runs it (an internal network, `dns: 127.0.0.1`) it resolves no outside name and reaches no outside address; the SAME image on a
// normal network does both (the control: the probe itself works and this computer is online). Needs Docker and an internet connection for the control; nothing is sent to the address it connects to.
//   pnpm exec vitest run --project selfhost deploy/selfhost/test/sbx-dns.docker.test.ts
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sweepStaleProbes } from './probe-sweep.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const PREFIX = 'prometheus-probe-p64-sbxdns';
const IMAGE = `${PREFIX}:it`;
const INTERNAL = `${PREFIX}-internal`;
const NORMAL = `${PREFIX}-normal`;

const service = /\n {2}doc-sandbox:\n([\s\S]*?)\n {2}[a-z][a-z-]*:\n/.exec(
  readFileSync(`${ROOT}deploy/selfhost/compose.yaml`, 'utf8'),
)?.[1];
const resolver = /dns: \['([0-9.]+)'\]/.exec(service ?? '')?.[1];

const docker = (args: string[]): string =>
  execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim();
const quietly = (args: string[]): void => {
  spawnSync('docker', args, { encoding: 'utf8' });
};

const PROBE_JS = `
const net = require('node:net');
const dns = require('node:dns');
const out = {};
dns.lookup('database.clamav.net', (e, a) => {
  out.resolve = e ? e.code : 'resolved';
  const s = net.connect({ host: '1.1.1.1', port: 443, timeout: 5000 });
  const done = (r) => { out.connect = r; console.log(JSON.stringify(out)); process.exit(0); };
  s.on('connect', () => done('connected'));
  s.on('timeout', () => done('timeout'));
  s.on('error', (err) => done(err.code));
});
`;
const probe = (network: string, extra: string[]): { resolve: string; connect: string } =>
  JSON.parse(
    docker([
      'run',
      '--rm',
      '--name',
      `${PREFIX}-run`,
      '--network',
      network,
      ...extra,
      '--read-only',
      '--cap-drop',
      'ALL',
      '--user',
      '10001:10001',
      '--entrypoint',
      'node',
      IMAGE,
      '-e',
      PROBE_JS,
    ]),
  ) as { resolve: string; connect: string };

beforeAll(() => {
  sweepStaleProbes(PREFIX);
  docker([
    'build',
    '-q',
    '-f',
    `${ROOT}deploy/images/Dockerfile`,
    '--target',
    'doc-sandbox',
    '-t',
    IMAGE,
    ROOT,
  ]);
  docker(['network', 'create', '--internal', INTERNAL]);
  docker(['network', 'create', NORMAL]);
}, 300_000);

afterAll(() => {
  quietly(['rm', '-f', `${PREFIX}-run`]);
  quietly(['network', 'rm', INTERNAL]);
  quietly(['network', 'rm', NORMAL]);
  quietly(['image', 'rm', IMAGE]);
});

describe('[ENG-T8 ADR-05, P6-4] the sandbox has no way out', () => {
  it('as the stack runs it: no outside name resolves and no outside address is reachable', () => {
    expect(resolver).toBe('127.0.0.1');
    const result = probe(INTERNAL, ['--dns', resolver ?? '']);
    expect(['EAI_AGAIN', 'ENOTFOUND']).toContain(result.resolve);
    expect(['ENETUNREACH', 'EHOSTUNREACH']).toContain(result.connect);
  });

  it('CONTROL: the same image on a normal network resolves and connects', () => {
    expect(probe(NORMAL, [])).toEqual({ resolve: 'resolved', connect: 'connected' });
  });
});
