// T8 P6-4 (ADR-S-T8-06/07): the real pinned clamd with its real configuration and the real guard script, on a throwaway internal network. Through the guard the dangerous commands are cut; the SAME bytes sent
// to clamd directly are answered (the control, which also shows that the guard is what stops them). Needs Docker; every object is named `prometheus-probe-p64-*` and removed by name.
//   pnpm exec vitest run --project selfhost deploy/selfhost/test/clamd-guard.docker.test.ts
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sweepStaleProbes } from './probe-sweep.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const COMPOSE = readFileSync(`${ROOT}deploy/selfhost/compose.yaml`, 'utf8');
const CLAMAV = /image: &clamav-image (\S+@sha256:[0-9a-f]{64})/.exec(COMPOSE)?.[1] ?? '';
const NODE = /image: (node:24-alpine@sha256:[0-9a-f]{64})/.exec(COMPOSE)?.[1] ?? '';

const PREFIX = 'prometheus-probe-p64-guard';
const NET = `${PREFIX}-net`;
const DB = `${PREFIX}-db`;
const CLAMD = `${PREFIX}-clamd`;
const GUARD = `${PREFIX}-guard`;
const CLIENT = `${PREFIX}-client`;

const docker = (args: string[]): string =>
  execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim();
const quietly = (args: string[]): void => {
  spawnSync('docker', args, { encoding: 'utf8' });
};
const remove = (): void => {
  for (const name of [CLIENT, GUARD, CLAMD]) quietly(['rm', '-f', '-v', name]);
  quietly(['network', 'rm', NET]);
  quietly(['volume', 'rm', DB]);
};

/** Sends the bytes and gives the reply, or `reset` when the peer cut the connection without one. */
const CLIENT_JS = `
const net = require('node:net');
const [host, what] = process.argv.slice(1);
const frame = (n) => { const h = Buffer.alloc(4); h.writeUInt32BE(n); return h; };
const stream = (body) => Buffer.concat([Buffer.from('zINSTREAM\\0'), frame(body.length), body, frame(0)]);
const eicar = 'X5O!P%@AP[4\\\\PZX54(P^)7CC)7}$' + 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
const bytes = what === 'eicar' ? stream(Buffer.from(eicar)) : what === 'oversize' ? stream(Buffer.alloc(17 * 1024 * 1024)) : Buffer.from(what + '\\0');
const chunks = [];
const s = net.connect({ host, port: 3310, timeout: 20000 });
const done = () => { console.log(chunks.length === 0 ? 'reset' : Buffer.concat(chunks).toString().replace(/\\0/g, '').trim()); process.exit(0); };
s.on('data', (d) => chunks.push(d));
s.on('error', done);
s.on('close', done);
s.on('timeout', () => { console.log('timeout'); process.exit(0); });
s.on('connect', () => s.write(bytes));
`;
const send = (host: string, what: string): string =>
  docker(['exec', CLIENT, 'node', '-e', CLIENT_JS, host, what]);

const HARDENED = ['--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--init'];

beforeAll(async () => {
  expect(CLAMAV).not.toBe('');
  expect(NODE).not.toBe('');
  sweepStaleProbes(PREFIX);
  remove();
  docker(['network', 'create', '--internal', NET]);
  docker(['volume', 'create', DB]);
  // as compose runs it: an EMPTY volume mounted read-only is filled from the image, so a first start needs no download
  docker([
    'run',
    '-d',
    '--name',
    CLAMD,
    '--network',
    NET,
    ...HARDENED,
    '--user',
    '100:101',
    '--tmpfs',
    '/tmp:rw,size=256m,mode=1777',
    '-v',
    `${DB}:/var/lib/clamav:ro`,
    '-v',
    `${ROOT}deploy/selfhost/config/clamd.conf:/etc/clamd/clamd.conf:ro`,
    '--entrypoint',
    'clamd',
    CLAMAV,
    '--foreground',
    '--config-file=/etc/clamd/clamd.conf',
  ]);
  docker([
    'run',
    '-d',
    '--name',
    GUARD,
    '--network',
    NET,
    ...HARDENED,
    '--user',
    '65534:65534',
    '-e',
    `CLAMD_UPSTREAM_HOST=${CLAMD}`,
    '-v',
    `${ROOT}deploy/images/clamd-guard/guard.mjs:/etc/clamd-guard/guard.mjs:ro`,
    NODE,
    'node',
    '/etc/clamd-guard/guard.mjs',
  ]);
  docker([
    'run',
    '-d',
    '--name',
    CLIENT,
    '--network',
    NET,
    NODE,
    'node',
    '-e',
    'setInterval(() => 0, 60000)',
  ]);
  for (let i = 0; i < 90; i += 1) {
    if (send(CLAMD, 'zPING') === 'PONG' && send(GUARD, 'zPING') === 'PONG') return;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`clamd did not answer: ${docker(['logs', '--tail', '20', CLAMD])}`);
}, 300_000);

afterAll(remove);

describe('[ENG-T8 ADR-07, P6-4] clamd-guard in front of the real clamd', () => {
  it('a scan passes through it: EICAR is found', () => {
    expect(send(GUARD, 'eicar')).toContain('FOUND');
    expect(send(GUARD, 'zVERSION')).toMatch(/^ClamAV \d/);
  });

  it.each(['zRELOAD', 'zSCAN /etc/hostname', 'zSTATS'])(
    '%s is reset by the guard; CONTROL: clamd itself answers it',
    (command) => {
      expect(send(GUARD, command)).toBe('reset');
      expect(send(CLAMD, command)).not.toBe('reset');
    },
  );

  it('a stream above 16 MiB is reset by the guard; CONTROL: clamd itself takes it (its own limit is higher)', () => {
    expect(send(GUARD, 'oversize')).toBe('reset');
    expect(send(CLAMD, 'oversize')).toContain('OK');
  });

  it('SHUTDOWN is reset and clamd stays up; CONTROL: sent to clamd directly it stops', async () => {
    expect(send(GUARD, 'zSHUTDOWN')).toBe('reset');
    expect(send(CLAMD, 'zPING')).toBe('PONG');
    send(CLAMD, 'zSHUTDOWN');
    for (let i = 0; i < 20 && docker(['inspect', CLAMD, '--format', '{{.State.Running}}']) === 'true'; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(docker(['inspect', CLAMD, '--format', '{{.State.Running}}'])).toBe('false');
  });
});
