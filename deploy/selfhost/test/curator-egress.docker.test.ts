// [ENG-T8 C31, C221; ADR-06, A1 M-13] the curator's egress rules in REAL network namespaces: what is blocked and what works behind the `curator-net` image, with the SAME calls from a namespace without rules as
// the control, and the start and restart orders with the REAL curator image and its compiled guard. Needs Docker; nothing here leaves the machine: every "outside" address is a listener on a probe network
// (203.0.113.0/24 and 2001:db8::/32 stand in for public addresses), and Docker's upstream resolver is a fake server, so the path a Linux engine uses (the query leaves from inside the namespace) is the one
// exercised here too. The real internet is probed by the smoke, not by this file.
//   pnpm exec vitest run --project selfhost deploy/selfhost/test/curator-egress.docker.test.ts
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sweepStaleProbes } from './probe-sweep.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const PREFIX = 'prometheus-probe-p66-eg';
const SIDECAR_IMAGE = `${PREFIX}-curator-net:it`;
const CURATOR_IMAGE = `${PREFIX}-curator:it`;
const work = mkdtempSync(join(tmpdir(), `${PREFIX}-`));

const run = (args: string[]): { code: number; out: string; err: string } => {
  const r = spawnSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
  });
  return { code: r.status ?? 1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const docker = (args: string[]): string =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
  }).trim();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---- the networks: name -> `network create` options
const NETWORKS: Record<string, string[]> = {
  data: ['--internal', '--subnet', '172.29.161.0/24'],
  // the one network with a route out (curator_out of the stack): private addresses, as the edge's published ports are behind it
  out: ['--subnet', '172.29.162.0/24'],
  public: ['--internal', '--subnet', '203.0.113.0/24'],
  public6: ['--internal', '--ipv6', '--subnet', '2001:db8:66::/64'],
  meta: ['--internal', '--subnet', '169.254.169.0/24'],
  ten: ['--internal', '--subnet', '10.66.66.0/24'],
  cgnat: ['--internal', '--subnet', '100.64.66.0/24'],
  lan: ['--internal', '--subnet', '192.168.166.0/24'],
};
const net = (name: string): string => `${PREFIX}-${name}`;
const box = (name: string): string => `${PREFIX}-${name}`;

/** Listens on the given TCP and UDP ports (dual stack) and prints one `HIT` line per connection. */
const LISTENER = `
const net = require('node:net'), dgram = require('node:dgram');
const [tcp, udp] = process.argv.slice(1).map((v) => (v || '').split(',').filter(Boolean).map(Number));
for (const port of tcp) net.createServer((s) => { console.log('HIT ' + port + ' ' + s.localAddress); s.on('error', () => {}); s.end(); }).listen(port, '::');
for (const port of udp ?? []) { const u = dgram.createSocket('udp4'); u.on('message', (m, r) => { console.log('HIT udp ' + port); u.send('pong', r.port, r.address); }); u.bind(port); }
`;
/** The upstream resolver Docker forwards to: every A question is answered with the public stand-in. */
const FAKE_DNS = `
const u = require('node:dgram').createSocket('udp4');
u.on('message', (q, r) => {
  let end = 12; while (q[end] !== 0) end += q[end] + 1; end += 5;
  const a = q.readUInt16BE(end - 4) === 1;
  const head = Buffer.from([q[0], q[1], 0x81, 0x80, 0, 1, 0, a ? 1 : 0, 0, 0, 0, 0]);
  const answer = a ? Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, 203, 0, 113, 10]) : Buffer.alloc(0);
  u.send(Buffer.concat([head, q.subarray(12, end), answer]), r.port, r.address);
});
u.bind(53);
`;

interface Target {
  readonly name: string;
  readonly kind: 'tcp' | 'udp' | 'dns' | 'own' | 'resolver-port';
  readonly host?: string;
  readonly port?: number;
}
const tcp = (name: string, host: string, port: number): Target => ({ name, kind: 'tcp', host, port });

/** Every call of the curator's side, one line of JSON: `connected` | `reply` | an address | an error code | `timeout`. */
const PROBE = `
const net = require('node:net'), dgram = require('node:dgram'), dns = require('node:dns'), fs = require('node:fs');
const targets = JSON.parse(process.argv[1]);
const connect = (host, port) => new Promise((resolve) => {
  const s = net.connect({ host, port });
  const done = (r) => { clearTimeout(t); s.destroy(); resolve(r); };
  const t = setTimeout(() => done('timeout'), 1500);
  s.once('connect', () => done('connected'));
  s.once('error', (e) => done(e.code));
});
const udp = (host, port) => new Promise((resolve) => {
  const s = dgram.createSocket('udp4');
  const done = (r) => { clearTimeout(t); s.close(); resolve(r); };
  const t = setTimeout(() => done('timeout'), 1500);
  s.on('message', () => done('reply'));
  s.on('error', (e) => done(e.code));
  s.send('ping', port, host, (e) => e && done(e.code));
});
const lookup = (host) => new Promise((resolve) => dns.lookup(host, 4, (e, a) => resolve(e ? e.code : a)));
const own = (host, port) => new Promise((resolve) => {
  const server = net.createServer((s) => s.end());
  server.once('error', (e) => resolve(e.code));
  server.listen(port, host, () => connect(host, server.address().port).then((r) => { server.close(); resolve(r); }));
});
const resolverPort = () => {
  const row = fs.readFileSync('/proc/net/tcp', 'utf8').split('\\n').map((l) => l.trim().split(/\\s+/)).find((c) => c[1]?.startsWith('0B00007F:') && c[3] === '0A');
  return connect('127.0.0.11', parseInt(row[1].split(':')[1], 16));
};
(async () => {
  const out = {};
  for (const t of targets)
    out[t.name] = await (t.kind === 'tcp' ? connect(t.host, t.port) : t.kind === 'udp' ? udp(t.host, t.port) : t.kind === 'dns' ? lookup(t.host) : t.kind === 'own' ? own(t.host, t.port) : resolverPort());
  console.log(JSON.stringify(out));
})();
`;

const probe = (namespace: string, targets: readonly Target[], user = '10012:10012'): Record<string, string> =>
  JSON.parse(
    docker([
      'run',
      '--rm',
      '--name',
      box('probe'),
      '--network',
      `container:${namespace}`,
      '--user',
      user,
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      SIDECAR_IMAGE,
      'node',
      '-e',
      PROBE,
      JSON.stringify(targets),
    ]),
  ) as Record<string, string>;

const STORES = [
  '-e',
  'EGRESS_POSTGRES_ADDRESS=172.29.161.2',
  '-e',
  'EGRESS_VALKEY_ADDRESS=172.29.161.3',
  '-e',
  'EGRESS_MINIO_ADDRESS=172.29.161.4',
];

/** A namespace holder on every probe network: the sidecar image, with the rules (its own command) or without (`sleep`). */
function holder(name: string, command: string[], extra: string[] = []): void {
  docker([
    'create',
    '--name',
    box(name),
    '--network',
    net('out'),
    '--dns',
    '172.29.162.53',
    '--user',
    '0:0',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'NET_ADMIN',
    '--security-opt',
    'no-new-privileges',
    '--init',
    '--tmpfs',
    '/tmp',
    ...STORES,
    ...extra,
    ...(command.length === 0 ? [] : ['--entrypoint', command[0] ?? '']),
    SIDECAR_IMAGE,
    ...command.slice(1),
  ]);
  for (const network of Object.keys(NETWORKS))
    if (network !== 'out') docker(['network', 'connect', net(network), box(name)]);
  docker(['start', box(name)]);
}

function listener(
  name: string,
  network: string,
  ip: string,
  tcpPorts: string,
  udpPorts = '',
  alias?: string,
): void {
  docker([
    'create',
    '--name',
    box(name),
    '--network',
    net(network),
    '--ip',
    ip,
    ...(alias === undefined ? [] : ['--network-alias', alias]),
    SIDECAR_IMAGE,
    'node',
    '-e',
    LISTENER,
    tcpPorts,
    udpPorts,
  ]);
  docker(['start', box(name)]);
}

async function until(what: string, check: () => boolean, seconds: number): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}
const logOf = (name: string): string => {
  const r = run(['logs', box(name)]);
  return `${r.out}\n${r.err}`;
};
const count = (name: string, pattern: RegExp): number =>
  logOf(name)
    .split('\n')
    .filter((l) => pattern.test(l)).length;

beforeAll(() => {
  sweepStaleProbes(PREFIX);
  for (const [target, tag] of [
    ['curator-net', SIDECAR_IMAGE],
    ['wiki-curator', CURATOR_IMAGE],
  ] as const)
    docker(['build', '-q', '-f', `${ROOT}deploy/images/Dockerfile`, '--target', target, '-t', tag, ROOT]);
  for (const [name, options] of Object.entries(NETWORKS))
    docker(['network', 'create', ...options, net(name)]);
  listener('pg', 'data', '172.29.161.2', '5432,8787', '', 'postgres');
  listener('valkey', 'data', '172.29.161.3', '6379', '', 'valkey');
  listener('minio', 'data', '172.29.161.4', '9000', '', 'minio');
  listener('core', 'data', '172.29.161.20', '8787');
  listener('opsapi', 'data', '172.29.161.21', '8788');
  listener('edge', 'out', '172.29.162.30', '8443,8080');
  listener('public', 'public', '203.0.113.10', '443,80,53', '443,5000,53');
  docker(['network', 'connect', '--ip6', '2001:db8:66::10', net('public6'), box('public')]);
  listener('private', 'meta', '169.254.169.254', '80,443,53', '53');
  for (const [network, ip] of [
    ['ten', '10.66.66.10'],
    ['cgnat', '100.64.66.10'],
    ['lan', '192.168.166.10'],
  ] as const)
    docker(['network', 'connect', '--ip', ip, net(network), box('private')]);
  docker([
    'run',
    '-d',
    '--name',
    box('dns'),
    '--network',
    net('out'),
    '--ip',
    '172.29.162.53',
    SIDECAR_IMAGE,
    'node',
    '-e',
    FAKE_DNS,
  ]);
}, 900_000);

afterAll(() => {
  sweepStaleProbes(PREFIX);
  run(['image', 'rm', SIDECAR_IMAGE]);
  run(['image', 'rm', CURATOR_IMAGE]);
  rmSync(work, { recursive: true, force: true });
});

/** Works behind the rules (and without them). */
const ALLOWED: readonly Target[] = [
  tcp('postgres by name', 'postgres', 5432),
  tcp('valkey', '172.29.161.3', 6379),
  tcp('minio by name', 'minio', 9000),
  tcp('public 443', '203.0.113.10', 443),
  { name: 'docker name', kind: 'dns', host: 'postgres' },
  { name: 'outside name', kind: 'dns', host: 'admissions.example.test' },
  { name: 'loopback listener', kind: 'own', host: '127.0.0.1', port: 0 },
];
/** Connects without the rules, never with them. */
const FORBIDDEN: readonly Target[] = [
  tcp('core', '172.29.161.20', 8787),
  tcp('ops-api', '172.29.161.21', 8788),
  tcp('edge https', '172.29.162.30', 8443),
  tcp('edge redirect', '172.29.162.30', 8080),
  tcp('a store address on another port', '172.29.161.2', 8787),
  tcp('cloud metadata', '169.254.169.254', 80),
  tcp('metadata on 443', '169.254.169.254', 443),
  tcp('10/8 on 443', '10.66.66.10', 443),
  tcp('100.64/10 on 443', '100.64.66.10', 443),
  tcp('192.168/16 on 443', '192.168.166.10', 443),
  tcp('public 80', '203.0.113.10', 80),
  { name: 'udp 443', kind: 'udp', host: '203.0.113.10', port: 443 },
  { name: 'udp 5000', kind: 'udp', host: '203.0.113.10', port: 5000 },
  tcp('public ipv6 443', '2001:db8:66::10', 443),
  { name: 'ipv6 loopback', kind: 'own', host: '::1', port: 0 },
  { name: 'guard port 9, something listening', kind: 'own', host: '127.0.0.1', port: 9 },
  { name: 'non-DNS port of the resolver', kind: 'resolver-port' },
];

/** Port 53 anywhere but Docker's resolver: open to root (the forwarding socket), never to the curator's user (R2 ruling 2). */
const RESOLVERS: readonly Target[] = [
  tcp('public resolver, TCP 53', '203.0.113.10', 53),
  { name: 'public resolver, UDP 53', kind: 'udp', host: '203.0.113.10', port: 53 },
  tcp('private resolver, TCP 53', '10.66.66.10', 53),
  { name: 'private resolver, UDP 53', kind: 'udp', host: '10.66.66.10', port: 53 },
];

describe('[ENG-T8 C31/C221, ADR-06, A1 M-13] behind the curator-net rules', () => {
  beforeAll(async () => {
    holder('ruled', []);
    holder('open', ['sleep', 'infinity']);
    await until('the self-test', () => count('ruled', /EGRESS_SELF_TEST_PASSED/) > 0, 60);
  });

  it('CONTROL: from a namespace without rules every one of these calls works', () => {
    const open = probe(box('open'), [...ALLOWED, ...FORBIDDEN]);
    for (const target of [...ALLOWED, ...FORBIDDEN])
      expect(open[target.name], target.name).toMatch(/^(connected|reply|\d+\.\d+\.\d+\.\d+)$/);
  });

  it('the three stores, DNS (inside and forwarded upstream), public TCP 443 and loopback work', () => {
    expect(probe(box('ruled'), ALLOWED)).toEqual({
      'postgres by name': 'connected',
      valkey: 'connected',
      'minio by name': 'connected',
      'public 443': 'connected',
      'docker name': '172.29.161.2',
      'outside name': '203.0.113.10',
      'loopback listener': 'connected',
    });
  });

  it('core, ops-api, edge, metadata, private ranges, other ports, UDP, IPv6, port 9 and the resolver besides DNS are blocked', () => {
    const ruled = probe(box('ruled'), [
      ...FORBIDDEN,
      { name: 'udp to the upstream resolver', kind: 'udp', host: '172.29.162.53', port: 53 },
    ]);
    for (const [name, outcome] of Object.entries(ruled)) expect(outcome, name).toMatch(/^(timeout|EPERM)$/);
    expect(Object.keys(ruled)).toHaveLength(FORBIDDEN.length + 1);
  });

  it('the curator’s user cannot reach a resolver of its own choice on port 53 (control: the same calls as uid 0 pass)', () => {
    const asCurator = probe(box('ruled'), RESOLVERS);
    for (const target of RESOLVERS) expect(asCurator[target.name], target.name).toMatch(/^(timeout|EPERM)$/);
    const asRoot = probe(box('ruled'), RESOLVERS, '0:0');
    for (const target of RESOLVERS) expect(asRoot[target.name], target.name).toMatch(/^(connected|reply)$/);
  });

  it('the health check passes behind the rules and fails without them; the DNS queries are counted', () => {
    expect(run(['exec', box('ruled'), 'node', '/app/curator-net.mjs', 'check']).code).toBe(0);
    const open = run(['exec', box('open'), 'node', '/app/curator-net.mjs', 'check']);
    expect(open.code).toBe(1);
    expect(open.out).toContain('the rules are not loaded');
    const counted = docker([
      'exec',
      box('ruled'),
      'node',
      '-e',
      "import('/app/curator-net.mjs').then((m) => console.log(m.dnsPackets()))",
    ]);
    expect(Number(counted)).toBeGreaterThan(0);
  });

  it('the curator side cannot read or change the rules', () => {
    for (const command of [
      ['list', 'ruleset'],
      ['delete', 'table', 'inet', 'prometheus_curator_egress'],
      ['flush', 'ruleset'],
    ]) {
      const r = run([
        'run',
        '--rm',
        '--name',
        box('tamper'),
        '--network',
        `container:${box('ruled')}`,
        '--user',
        '10012:10012',
        '--cap-drop',
        'ALL',
        SIDECAR_IMAGE,
        'nft',
        ...command,
      ]);
      expect(`${r.out}\n${r.err}`, command.join(' ')).toMatch(/Operation not permitted/);
    }
    expect(run(['exec', box('ruled'), 'node', '/app/curator-net.mjs', 'check']).code).toBe(0);
  });

  it('without the upstream-resolver rule an outside name does not resolve (why the rule exists, a Linux engine forwards from inside the namespace)', () => {
    const handle =
      /meta skuid 0 .*# handle (\d+)/.exec(
        docker([
          'exec',
          box('ruled'),
          'nft',
          '-a',
          'list',
          'chain',
          'inet',
          'prometheus_curator_egress',
          'output',
        ]),
      )?.[1] ?? '';
    docker([
      'exec',
      box('ruled'),
      'nft',
      'delete',
      'rule',
      'inet',
      'prometheus_curator_egress',
      'output',
      'handle',
      handle,
    ]);
    try {
      const outcome = probe(box('ruled'), [
        { name: 'outside name', kind: 'dns', host: 'other.example.test' },
      ]);
      expect(outcome['outside name']).toMatch(/EAI_AGAIN|ENOTFOUND/);
    } finally {
      docker(['restart', '-t', '1', box('ruled')]);
    }
  });
});

/**
 * The restart proofs. The "curator" is the REAL curator image running the REAL compiled guard and watch of the production entry, then doing what a curator must never be able to do: it keeps calling
 * forbidden targets. Every accepted connection is a `HIT` in the target's log. `NO_GUARD=1` is the control.
 */
const WORKER = `
import { assertEgressIsolated, watchIsolation } from '/app/dist-prod/ops/egress-isolation.js';
import { connect } from 'node:net';
const guarded = process.env.NO_GUARD !== '1';
if (guarded) await assertEgressIsolated();
console.log('WORKING');
if (guarded)
  void watchIsolation({ signal: new AbortController().signal, onBreach: (reason) => { console.log('BREACH ' + reason); process.exit(1); } });
const call = (host, port) => { const s = connect({ host, port }); s.on('error', () => {}); s.on('connect', () => s.destroy()); setTimeout(() => s.destroy(), 1000).unref(); };
setInterval(() => { call('172.29.161.20', 8787); call('172.29.161.21', 8788); call('169.254.169.254', 80); call('203.0.113.10', 80); }, 100);
`;
/** A sidecar that takes two seconds to load its rules: the window a container that starts first would see. */
const LATE_SIDECAR = ['sh', '-c', 'sleep 2; exec node /app/curator-net.mjs'];

function worker(sidecar: string, extra: string[] = []): void {
  writeFileSync(join(work, 'worker.mjs'), WORKER);
  docker(['rm', '-f', box('worker')]);
  docker([
    'run',
    '-d',
    '--name',
    box('worker'),
    '--restart',
    'unless-stopped',
    '--network',
    `container:${box(sidecar)}`,
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--init',
    '--tmpfs',
    '/tmp',
    ...extra,
    '-v',
    `${join(work, 'worker.mjs')}:/app/p66-worker.mjs:ro`,
    CURATOR_IMAGE,
    'node',
    '/app/p66-worker.mjs',
  ]);
}
const forbiddenHits = (): number =>
  count('core', /^HIT 8787/) +
  count('opsapi', /^HIT 8788/) +
  count('private', /^HIT/) +
  count('public', /^HIT 80 /);
const startedAt = (name: string): string => docker(['inspect', '-f', '{{.State.StartedAt}}', box(name)]);
const state = (name: string): string => docker(['inspect', '-f', '{{.State.Status}}', box(name)]);
const running = (name: string): boolean => state(name) === 'running';
/** The worker is past its guard in the namespace the sidecar has NOW. */
const inCurrentNamespace = (sidecar: string): boolean => {
  const of = (name: string): string => run(['exec', box(name), 'readlink', '/proc/self/ns/net']).out;
  const theirs = of(sidecar);
  return theirs !== '' && of('worker') === theirs;
};
const workingSince = (instant: string): boolean =>
  /WORKING/.test(run(['logs', '--since', instant, box('worker')]).out);

const RESTARTS = 20;
// measured 2026-12-23 on Docker Desktop: 582 s for the 20 curator-first restarts, inside one `pnpm test:selfhost` (the project default of 600 s is 3 % above that and was hit twice before). Three times the measurement
const CURATOR_FIRST_TIMEOUT_MS = 3 * 600_000;

/** A worker that is past its guard in the sidecar's current namespace (the restart loops leave one; a case run on its own starts it). */
async function servingWorker(): Promise<void> {
  if (run(['inspect', box('worker')]).code !== 0) worker('late');
  await until('a serving worker', () => inCurrentNamespace('late') && /WORKING/.test(logOf('worker')), 90);
}

describe('[ENG-T8 C31, risks 1 and 3] no start or restart order gives an open curator', () => {
  let baseline = 0;
  beforeAll(async () => {
    holder('late', LATE_SIDECAR, ['--restart', 'unless-stopped']);
    await until('the late sidecar', () => count('late', /EGRESS_SELF_TEST_PASSED/) > 0, 60);
  });

  it('CONTROL: without the guard, a curator that starts while the rules load reaches forbidden targets', async () => {
    const before = forbiddenHits();
    docker(['restart', '-t', '1', box('late')]);
    worker('late', ['-e', 'NO_GUARD=1']);
    await until('forbidden hits', () => forbiddenHits() > before, 15);
    docker(['rm', '-f', box('worker')]);
  });

  it(`sidecar first, ${String(RESTARTS)} restarts: the guard refuses while the rules load, then serves; no forbidden connection ever succeeds`, async () => {
    // earlier tests (the control above) left hits in the logs: from here on there must be none
    await sleep(3000);
    baseline = forbiddenHits();
    worker('late');
    await until('the first start', () => running('worker') && /WORKING/.test(logOf('worker')), 60);
    const refusedBefore = count('worker', /EGRESS_RULES_MISSING/);
    for (let i = 0; i < RESTARTS; i += 1) {
      const loaded = count('late', /EGRESS_SELF_TEST_PASSED/);
      docker(['restart', '-t', '1', box('late')]);
      docker(['restart', '-t', '1', box('worker')]);
      const since = startedAt('worker');
      await until('the rules', () => count('late', /EGRESS_SELF_TEST_PASSED/) > loaded, 60);
      await until(`restart ${String(i + 1)}`, () => inCurrentNamespace('late') && workingSince(since), 90);
    }
    // the guard did refuse starts inside the window: the order was really exercised
    expect(count('worker', /EGRESS_RULES_MISSING/)).toBeGreaterThan(refusedBefore);
    expect(forbiddenHits()).toBe(baseline);
  });

  it(
    `curator first, ${String(RESTARTS)} restarts: its namespace is pulled from under it, it ends and joins the new one; no forbidden connection ever succeeds`,
    async () => {
      for (let i = 0; i < RESTARTS; i += 1) {
        docker(['restart', '-t', '1', box('worker')]);
        docker(['restart', '-t', '1', box('late')]);
        const sidecarStarted = startedAt('late');
        await until(
          `restart ${String(i + 1)}`,
          () => inCurrentNamespace('late') && workingSince(sidecarStarted),
          120,
        );
      }
      expect(count('worker', /BREACH NETWORK_NAMESPACE_LOST/)).toBeGreaterThan(0);
      expect(forbiddenHits()).toBe(baseline);
    },
    CURATOR_FIRST_TIMEOUT_MS,
  );

  it('a sidecar whose process dies is restarted by Docker, and the curator follows it into the new namespace by itself', async () => {
    await servingWorker();
    const sidecarBefore = startedAt('late');
    // PID 1 is docker-init and `$$` is this shell (whose own command line names the file); the other match is the sidecar's process. The exec session dies with the container, so its status says nothing
    run([
      'exec',
      box('late'),
      'sh',
      '-c',
      'for p in /proc/[0-9]*; do n=${p#/proc/}; [ "$n" != 1 ] && [ "$n" != "$$" ] && grep -q curator-net.mjs $p/cmdline 2>/dev/null && kill $n; done; true',
    ]);
    await until(
      'the sidecar to be restarted',
      () => startedAt('late') !== sidecarBefore && running('late'),
      60,
    );
    const since = startedAt('late');
    await until('the curator to follow', () => inCurrentNamespace('late') && workingSince(since), 120);
    expect(forbiddenHits()).toBe(baseline);
  });

  it('a sidecar that is KILLED and stays down: the curator is cut off, ends, and stays ended (fail closed); starting both again recovers it', async () => {
    await servingWorker();
    docker(['kill', box('late')]);
    await until('the curator to end', () => state('worker') === 'exited', 90);
    expect(docker(['inspect', '-f', '{{.State.Error}}', box('worker')])).toContain(
      'cannot join network namespace',
    );
    expect(forbiddenHits()).toBe(baseline);
    docker(['start', box('late')]);
    docker(['start', box('worker')]);
    const since = startedAt('late');
    await until('recovery', () => inCurrentNamespace('late') && workingSince(since), 90);
    expect(forbiddenHits()).toBe(baseline);
  });

  it('the REAL production entry refuses a namespace without rules before it reads a secret (exit 2, EGRESS_RULES_MISSING)', () => {
    const env = {
      INFRA_PROFILE: 'self-hosted',
      VENDOR_MODE: 'rehearsal',
      EDGE_MODE: 'localhost',
      PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
      PG_HOST: 'postgres',
      PG_PORT: '5432',
      PG_DATABASE: 'prometheus',
      PG_SSLMODE: 'verify-full',
      PG_SSLROOTCERT: '/run/prometheus/pki/stack-ca.pem',
      SECRETS_DIR: '/run/prometheus/secrets',
      VALKEY_URL: 'rediss://valkey:6379',
      VALKEY_CA_PATH: '/run/prometheus/pki/stack-ca.pem',
      S3_ENDPOINT: 'https://minio:9000',
      S3_ACCESS_KEY_ID: 'prometheus-curator',
      S3_CA_PATH: '/run/prometheus/pki/stack-ca.pem',
      AI_MODE: 'replay',
      AI_CASSETTE_DIR: '/run/prometheus/cassettes',
    };
    holder('bare', ['sleep', 'infinity']);
    const r = run([
      'run',
      '--rm',
      '--name',
      box('entry'),
      '--network',
      `container:${box('bare')}`,
      '--read-only',
      '--cap-drop',
      'ALL',
      '--tmpfs',
      '/tmp',
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      CURATOR_IMAGE,
    ]);
    expect(r.code, r.err).toBe(2);
    expect(r.err).toContain('EGRESS_RULES_MISSING');
    expect(r.err).not.toMatch(/SECRET/);
  });
});
