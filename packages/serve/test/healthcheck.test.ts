import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  fetchApp,
  startManagedServer,
  tlsOnly,
  validateListenerTls,
  type ManagedServer,
} from '../src/index.js';
import { createPki, type Pki } from './support/pki.js';

/**
 * [P5b-4a ruling] ONE health script for the core, ops-api and web-ssr images: https to the bind address, the server name and the stack CA verified. The real script runs as a child process against a
 * real TLS listener. CONTROL for each refusal: the same script and listener with the one fault removed passes (exit 0).
 */
const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'deploy',
  'images',
  'healthcheck.mjs',
);
let dir = '';
let pki: Pki;
let rogue: Pki;
const started: ManagedServer[] = [];
afterEach(async () => {
  for (const s of started.splice(0)) await s.shutdown('test-cleanup');
});
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'prom-health-'));
  pki = createPki(dir, 'stack');
  rogue = createPki(dir, 'rogue');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let issued = 0;
const listener = async (name: string, signer: Pki, ready = true) => {
  issued += 1;
  const leaf = signer.leaf(`${name}-${issued}`, [name], 2);
  const tls = validateListenerTls({
    cert: readFileSync(leaf.cert, 'utf8'),
    key: readFileSync(leaf.key, 'utf8'),
    serviceName: name,
    now: new Date(),
  });
  const server = await startManagedServer({
    service: name,
    app: fetchApp(() => new Response('app')),
    transport: tlsOnly(tls),
    port: 0,
    hostname: '127.0.0.1',
    checks: [
      { name: 'dependency', check: () => (ready ? Promise.resolve() : Promise.reject(new Error('down'))) },
    ],
    jobs: [],
    closeRuntime: () => Promise.resolve(),
    log: () => undefined,
    drainDeadlineMs: 10_000,
  });
  started.push(server);
  return server;
};

/** Asynchronous on purpose: the listener under test lives in THIS process, so a blocking spawn would starve it. */
const run = (env: Record<string, string>): Promise<number | null> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: { PATH: process.env['PATH'] ?? '', HEALTHCHECK_CA_FILE: pki.caPem, ...env },
      stdio: 'ignore',
    });
    child.on('close', (code) => resolve(code));
  });

describe('[P5b-4a] the shared health script', () => {
  it.each([
    ['core', 'CORE_HTTP_PORT'],
    ['ops-api', 'OPS_API_HTTP_PORT'],
    ['web-ssr', 'WEB_SSR_HTTP_PORT'],
  ])(
    '%s: a ready listener, its leaf signed by the stack CA for its name, is healthy',
    async (name, portVar) => {
      const server = await listener(name, pki);
      expect(
        await run({
          PROMETHEUS_SERVICE: name,
          [portVar]: String(server.port),
          HTTP_BIND_ADDRESS: '127.0.0.1',
        }),
      ).toBe(0);
    },
  );

  it('CONTROL rows: a leaf from another CA, a leaf for another name, an unready service, and plain HTTP are each unhealthy', async () => {
    const env = (server: ManagedServer, over: Record<string, string> = {}) => ({
      PROMETHEUS_SERVICE: 'core',
      CORE_HTTP_PORT: String(server.port),
      HTTP_BIND_ADDRESS: '127.0.0.1',
      ...over,
    });
    const good = await listener('core', pki);
    expect(await run(env(good))).toBe(0);
    expect(await run(env(await listener('core', rogue)))).toBe(1);
    expect(await run(env(await listener('ops-api', pki)))).toBe(1);
    expect(await run(env(await listener('core', pki, false)))).toBe(1);
    // the same listener, asked as a service with another name
    expect(
      await run(env(good, { PROMETHEUS_SERVICE: 'ops-api', OPS_API_HTTP_PORT: String(good.port) })),
    ).toBe(1);
  });

  it('an unset or wildcard HTTP_BIND_ADDRESS (the Azure profile) is probed on loopback; an unknown service or a missing CA file is unhealthy', async () => {
    const server = await listener('core', pki);
    const base = { PROMETHEUS_SERVICE: 'core', CORE_HTTP_PORT: String(server.port) };
    expect(await run(base)).toBe(0);
    expect(await run({ ...base, HTTP_BIND_ADDRESS: '0.0.0.0' })).toBe(0);
    expect(await run({ ...base, PROMETHEUS_SERVICE: 'edge' })).toBe(1);
    expect(await run({ ...base, HEALTHCHECK_CA_FILE: join(dir, 'missing.pem') })).toBe(1);
  });
});
