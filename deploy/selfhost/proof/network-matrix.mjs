// T8 P6-7: the FULL network matrix of the running stack. Every source (a running service) tries every listening port of every other service on every address that service has, from inside the source's own network
// namespace (a throwaway Node container joined to it, so the curator's egress rules apply to it). The expectation is computed from the service table: allowed only over a network both are on, only on the networks
// the listener binds, and from the curator's namespace only to the three stores. Nothing is left out by hand: the listening sockets of every container are read from /proc/net and must be exactly the ones listed here.
import { spawnSync } from 'node:child_process';
import { SERVICE_TABLE, composeServices, oneShotServices } from '../service-table.mjs';

/** The TCP ports each service listens on (loopback-only sockets are not listed: nothing else can reach them). */
export const LISTENERS = Object.freeze({
  postgres: [5432],
  valkey: [6379],
  minio: [9000],
  core: [8787],
  'ops-api': [8788],
  'web-ssr': [7111],
  edge: [8080, 8443],
  mailpit: [1025, 8025],
  clamd: [3310],
  'clamd-guard': [3310],
  'doc-sandbox': [8080],
});

/** The applications bind ONE address each (HTTP_BIND_ADDRESS): only this network of theirs has a listener. */
export const BINDS = Object.freeze({ core: 'front', 'ops-api': 'ops_front', 'web-ssr': 'front' });

/** The ports Docker publishes on the host (the edge's two, and the mail viewer in a rehearsal), by service. */
export const PUBLISHED = Object.freeze({ edge: [8080, 8443], mailpit: [8025] });

/** The networks with a route out (every other network of the stack is `internal: true`; the run checks this against Docker). */
export const OPEN_NETWORKS = Object.freeze(['edge_pub', 'mail_pub', 'core_out', 'clamav_out', 'curator_out']);

/** What the curator's egress rules let out inside the stack (curator-net owns the namespace, so both of them). */
const BEHIND_RULES = ['curator', 'curator-net'];
const RULED_TARGETS = ['postgres', 'valkey', 'minio'];

const rowOf = (service, table) => table.find((row) => row.service === service);
/** The networks a service is on: its own, or those of the service whose namespace it lives in. */
export function networksOf(service, table = SERVICE_TABLE) {
  const row = rowOf(service, table);
  return row.joins === undefined ? [...row.networks] : networksOf(row.joins, table);
}

/** Is a TCP connect from `source` to `target` (on the network `network`, port `port`) allowed by the table? */
export function allowed(source, target, network, port, table = SERVICE_TABLE) {
  if (!(LISTENERS[target] ?? []).includes(port)) return false;
  if (!networksOf(source, table).includes(network) || !networksOf(target, table).includes(network))
    return false;
  if (BINDS[target] !== undefined && BINDS[target] !== network) return false;
  return !BEHIND_RULES.includes(source) || RULED_TARGETS.includes(target);
}

/**
 * The one thing the table does not decide: a PUBLISHED port, on the open network it is published through, seen from a container that is on ANOTHER open network. Publishing is reachability: Docker Desktop lets such
 * a container connect to the published container's address directly; a Linux engine with its bridge isolation may not. Either outcome is accepted, and the pairs that did connect are reported by name. A source
 * without any open network has no route at all, and the curator's rules refuse every private address: both stay strict.
 */
export function publishedCrossing(source, target, network, port, table = SERVICE_TABLE) {
  return (
    (PUBLISHED[target] ?? []).includes(port) &&
    OPEN_NETWORKS.includes(network) &&
    !BEHIND_RULES.includes(source) &&
    !networksOf(source, table).includes(network) &&
    networksOf(source, table).some((n) => OPEN_NETWORKS.includes(n))
  );
}

const PROBE = `
const net = require('node:net');
const targets = JSON.parse(process.argv[1]);
Promise.all(targets.map(([host, port]) => new Promise((done) => {
  const s = net.connect({ host, port, timeout: 3000 });
  const end = (r) => { s.destroy(); done(r); };
  s.on('connect', () => end('connected'));
  s.on('timeout', () => end('timeout'));
  s.on('error', (e) => end(e.code ?? e.message));
}))).then((r) => { console.log(JSON.stringify(r)); process.exit(0); });
`;

const docker = (args) =>
  spawnSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
  });

/** Listening TCP ports of a container's namespace that are reachable from outside it (not bound to a loopback address). */
function listeningPorts(name, image, probeName) {
  const r = docker([
    'run',
    '--rm',
    '--name',
    probeName,
    '--network',
    `container:${name}`,
    image,
    'sh',
    '-c',
    'cat /proc/net/tcp /proc/net/tcp6',
  ]);
  if (r.status !== 0) throw new Error(`cannot read the sockets of ${name}: ${r.stderr}`);
  const ports = new Set();
  for (const line of r.stdout.split('\n')) {
    const cells = line.trim().split(/\s+/);
    if (cells[3] !== '0A') continue;
    const [address, port] = cells[1].split(':');
    // little-endian hex: 127.x.x.x ends in 7F; ::1 is 31 zeros and one 01 in the last word
    const loopback =
      address.length === 8
        ? address.endsWith('7F')
        : address === '00000000000000000000000001000000' || address.endsWith('7F');
    if (!loopback) ports.add(Number.parseInt(port, 16));
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * Runs the matrix over the running containers of `project`. Returns { rows, red, listeners, attachments }: `rows` = every pair tried, `red` = those whose outcome is not the table's, `listeners` = services whose
 * sockets differ from LISTENERS, `attachments` = services whose networks differ from the table's.
 */
export function runMatrix({ project, mode = 'rehearsal', image = 'node:24-alpine', probeName }) {
  const running = composeServices(mode).filter((s) => !oneShotServices().includes(s));
  const container = (service) => `${project}-${service}-1`;
  const addresses = {};
  const attachments = [];
  for (const service of running) {
    const r = docker(['inspect', container(service), '--format', '{{json .NetworkSettings.Networks}}']);
    if (r.status !== 0) throw new Error(`no container for ${service}`);
    addresses[service] = Object.fromEntries(
      Object.entries(JSON.parse(r.stdout)).map(([k, v]) => [k.replace(`${project}_`, ''), v.IPAddress]),
    );
    const own = rowOf(service, SERVICE_TABLE).joins === undefined ? networksOf(service) : [];
    const have = Object.keys(addresses[service]).sort().join();
    if (have !== [...own].sort().join()) attachments.push(`${service}: on [${have}], table [${own.join()}]`);
  }

  // the split into open and internal networks, as Docker has it
  for (const network of new Set(Object.values(addresses).flatMap((a) => Object.keys(a)))) {
    const r = docker(['network', 'inspect', `${project}_${network}`, '--format', '{{.Internal}}']);
    if ((r.stdout.trim() === 'false') !== OPEN_NETWORKS.includes(network))
      attachments.push(`network ${network}: internal=${r.stdout.trim()}`);
  }

  const listeners = [];
  for (const service of running) {
    if (rowOf(service, SERVICE_TABLE).joins !== undefined) continue;
    const found = listeningPorts(container(service), image, probeName);
    const want = [...(LISTENERS[service] ?? [])].sort((a, b) => a - b);
    if (found.join() !== want.join())
      listeners.push(`${service}: listens on [${found.join()}], expected [${want.join()}]`);
  }

  const targets = running.flatMap((target) =>
    (LISTENERS[target] ?? []).flatMap((port) =>
      Object.entries(addresses[target])
        .filter(([, ip]) => ip !== '')
        .map(([network, ip]) => ({ target, network, ip, port })),
    ),
  );
  const rows = [];
  for (const source of running) {
    const list = targets.filter((t) => t.target !== source);
    const r = docker([
      'run',
      '--rm',
      '--name',
      probeName,
      '--network',
      `container:${container(source)}`,
      image,
      'node',
      '-e',
      PROBE,
      JSON.stringify(list.map((t) => [t.ip, t.port])),
    ]);
    if (r.status !== 0) throw new Error(`probe in ${source} failed: ${r.stderr}`);
    const outcomes = JSON.parse(r.stdout.trim().split('\n').pop());
    for (const [i, t] of list.entries()) {
      const expected = allowed(source, t.target, t.network, t.port);
      const published = !expected && publishedCrossing(source, t.target, t.network, t.port);
      rows.push({
        source,
        ...t,
        expected,
        published,
        outcome: outcomes[i],
        ok: published || expected === (outcomes[i] === 'connected'),
      });
    }
  }
  return {
    rows,
    red: rows.filter((row) => !row.ok),
    crossings: rows.filter((row) => row.published && row.outcome === 'connected'),
    listeners,
    attachments,
    sources: running.length,
  };
}

export const describeRow = (row) =>
  `${row.source} -> ${row.target}:${String(row.port)} on ${row.network}: ${row.outcome} (table: ${row.expected ? 'allowed' : 'refused'})`;
