// The sidecar that OWNS the wiki-curator's network namespace (ENG-T8 ADR-06, T8 P6-6). `node curator-net.mjs`: load the egress rules, prove them, then stay and log the DNS volume hourly. `node curator-net.mjs
// check`: the health check (the same proofs, no change). The curator joins this namespace (`network_mode: service:curator-net`) with no capability, so it cannot change what is loaded here.
//
// It keeps NET_ADMIN, its only capability, for as long as it runs: reading the DNS counter (M-13) needs it. It has no listener and reads no input but its three store addresses.
import { execFileSync } from 'node:child_process';
import { connect } from 'node:net';
import { pathToFileURL } from 'node:url';
import { DNS_COUNTER, GUARD_PORT, STORE_PORTS, TABLE, renderRules } from './egress-rules.mjs';

const METADATA_ADDRESS = '169.254.169.254';
const HOUR_MS = 60 * 60 * 1000;
const PROBE_WINDOW_MS = 2000;

const log = (event, extra = {}) => console.log(JSON.stringify({ service: 'curator-net', event, ...extra }));

/** `connected` | `timeout` | the error code. A timeout is judged only after pending socket errors were delivered (a stalled event loop must not turn a refusal into a timeout). */
export function probe(host, port, windowMs = PROBE_WINDOW_MS) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    let timer;
    const done = (outcome) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    socket.once('connect', () => done('connected'));
    socket.once('error', (error) => done(error.code ?? 'error'));
    timer = setTimeout(() => setImmediate(() => done('timeout')), windowMs);
  });
}

export function storesFrom(env) {
  return {
    postgres: env.EGRESS_POSTGRES_ADDRESS,
    valkey: env.EGRESS_VALKEY_ADDRESS,
    minio: env.EGRESS_MINIO_ADDRESS,
  };
}

/** The problems with the rules as they are NOW (empty when they hold): the guard port is dropped, the database is reachable, the metadata address is not. */
export async function selfTest(stores, probeOnce = probe) {
  const problems = [];
  const guard = await probeOnce('127.0.0.1', GUARD_PORT);
  if (guard !== 'timeout') problems.push(`the guard port answered ${guard}: the rules are not loaded`);
  const database = await probeOnce(stores.postgres, STORE_PORTS.postgres);
  if (database !== 'connected') problems.push(`postgres is not reachable: ${database}`);
  const metadata = await probeOnce(METADATA_ADDRESS, 80);
  if (metadata === 'connected') problems.push('the cloud metadata address is reachable');
  return problems;
}

/** Packets the DNS accept rule has counted since the rules were loaded. */
export function dnsPackets() {
  const listed = execFileSync('nft', ['-j', 'list', 'counter', 'inet', TABLE, DNS_COUNTER], {
    encoding: 'utf8',
  });
  return JSON.parse(listed).nftables.find((entry) => entry.counter !== undefined).counter.packets;
}

async function main() {
  const stores = storesFrom(process.env);
  // one file, one transaction: all of the rules or none of them
  execFileSync('nft', ['-f', '-'], { input: renderRules(stores) });
  log('EGRESS_RULES_LOADED');
  const problems = await selfTest(stores);
  if (problems.length > 0) {
    // the rules stay (nothing is loosened on a failed proof); the restart policy tries again
    log('EGRESS_SELF_TEST_FAILED', { severity: 'P1', problems });
    process.exit(1);
  }
  log('EGRESS_SELF_TEST_PASSED');
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => process.exit(0));
  let reported = 0;
  setInterval(() => {
    const packets = dnsPackets();
    log('DNS_QUERY_VOLUME', { packets_last_hour: packets - reported, packets_total: packets });
    reported = packets;
  }, HOUR_MS);
}

async function check() {
  const problems = await selfTest(storesFrom(process.env));
  if (problems.length > 0) console.log(problems.join('; '));
  process.exit(problems.length === 0 ? 0 : 1);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = process.argv[2] === 'check' ? check : main;
  run().catch((error) => {
    log('EGRESS_SETUP_FAILED', { severity: 'P1', error: error instanceof Error ? error.message : 'unknown' });
    process.exit(1);
  });
}
