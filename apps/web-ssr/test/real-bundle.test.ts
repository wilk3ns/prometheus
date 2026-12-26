import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createPki } from '../../../packages/serve/test/support/pki.js';
import { startCoreReplay, type CoreReplay } from './support/core-replay.js';

/**
 * [P5b-4a ruling 1] The REAL web-public server bundle behind the real `startWebSsr`, TLS only, in a child process (the production listener code, the real Astro handler, a recorded core). Proved: a wiki page
 * answers 200 on the deployment's origin and never names `site.invalid`; the visitor address the edge wrote is the ONLY header core receives from the visitor's request (a forged `x-prom-country`, any other
 * `x-prom-*`, `x-forwarded-for` and a malformed address are not forwarded); `/healthz` and `/readyz` answer over TLS. (That the image serves no static file, because it has no `dist/client`, is an image row: here the build's `dist/client` sits beside the bundle.) The SIGTERM rows run against the real image (`test:web-ssr-image`, Linux): Windows delivers no SIGTERM to node.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const BUNDLE = join(HERE, '..', '..', 'web-public', 'dist', 'server', 'entry.mjs');
const SITE = 'https://prometheusedu.eu';
let dir = '';
let ca = '';
let cert = '';
let key = '';
let replay: CoreReplay;
let child: ChildProcess | undefined;

beforeAll(async () => {
  expect(existsSync(BUNDLE), 'build the web-public server bundle first (pnpm build)').toBe(true);
  dir = mkdtempSync(join(tmpdir(), 'prom-ssr-'));
  const pki = createPki(dir, 'stack');
  const leaf = pki.leaf('web-ssr', ['web-ssr'], 2);
  cert = leaf.cert;
  key = leaf.key;
  ca = readFileSync(pki.caPem, 'utf8');
  replay = await startCoreReplay();
});
afterAll(() => {
  replay.server.close();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  child?.kill();
  child = undefined;
  replay.seen.length = 0;
});

async function startSsr(over: Record<string, string> = {}): Promise<number> {
  const proc = spawn(process.execPath, ['--import', 'tsx', join(HERE, 'support', 'ssr-child.ts')], {
    cwd: join(HERE, '..'),
    env: {
      PATH: process.env['PATH'] ?? '',
      SystemRoot: process.env['SystemRoot'] ?? '',
      SSR_CERT: cert,
      SSR_KEY: key,
      SSR_BUNDLE: BUNDLE,
      SSR_PORT: '0',
      SSR_PLAIN_ORIGIN: '1',
      PUBLIC_SITE_ORIGIN: SITE,
      WIKI_API_ORIGIN: `http://127.0.0.1:${replay.port}`,
      CLIENT_IP_HEADER: 'x-prom-client-ip',
      ...over,
    },
  });
  child = proc;
  let buffer = '';
  let stderr = '';
  proc.stderr?.on('data', (c: Buffer) => (stderr += c.toString()));
  return new Promise<number>((resolve, reject) => {
    proc.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      for (const line of buffer.split('\n')) {
        try {
          const event = JSON.parse(line) as { event?: string; port?: number };
          if (event.event === 'LISTENING' && event.port !== undefined) resolve(event.port);
        } catch {
          // a partial line
        }
      }
    });
    proc.once('close', (code) =>
      reject(new Error(`the SSR child ended with ${String(code)}: ${stderr.slice(-600)}`)),
    );
  });
}

const get = (
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> =>
  new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, ca, servername: 'web-ssr', headers, agent: false },
      (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on('error', reject);
    req.end();
  });

describe('[P5b-4a] the real web-public server bundle behind web-ssr', () => {
  it('a wiki page answers 200 on the deployment origin, with no site.invalid anywhere', async () => {
    const port = await startSsr();
    const page = await get(port, '/az/wiki/', { 'x-prom-client-ip': '203.0.113.9' });
    expect(page.status).toBe(200);
    expect(page.body).toContain(`${SITE}/az/wiki/`);
    expect(page.body).not.toContain('site.invalid');
    expect(page.body).toContain('/_astro/');
  }, 60_000);

  it('CONTROL: without PUBLIC_SITE_ORIGIN the loader refuses (exit) and nothing listens', async () => {
    await expect(startSsr({ PUBLIC_SITE_ORIGIN: '' })).rejects.toThrow(/ended with/);
  }, 60_000);

  it('core receives the visitor address and no other client-sent header: forged x-prom-*, x-forwarded-for and a malformed address are dropped', async () => {
    const port = await startSsr();
    await get(port, '/az/wiki/', {
      'x-prom-client-ip': '203.0.113.9',
      'x-prom-country': 'AZ',
      'x-prom-evil': '1',
      'x-forwarded-for': '198.51.100.1',
      cookie: 'session=abc',
    });
    expect(replay.seen.length).toBeGreaterThan(0);
    for (const headers of replay.seen) {
      expect(headers['x-prom-client-ip']).toBe('203.0.113.9');
      expect(Object.keys(headers).filter((h) => h.startsWith('x-prom-'))).toEqual(['x-prom-client-ip']);
      expect(headers['x-forwarded-for']).toBeUndefined();
      expect(headers['cookie']).toBeUndefined();
    }
  }, 60_000);

  it('CONTROL: a request with no visitor address, and one with a malformed address, forward none (core would see the SSR, never an invented visitor)', async () => {
    const port = await startSsr();
    await get(port, '/az/wiki/universities/polimi', {});
    await get(port, '/ru/wiki/', { 'x-prom-client-ip': 'not-an-ip, <script>' });
    expect(replay.seen.length).toBeGreaterThan(0);
    for (const headers of replay.seen) expect(headers['x-prom-client-ip']).toBeUndefined();
  }, 60_000);

  it('/healthz is liveness and /readyz readiness, both over TLS', async () => {
    const port = await startSsr();
    expect((await get(port, '/healthz')).body).toBe('{"status":"ok","service":"web-ssr"}');
    expect(JSON.parse((await get(port, '/readyz')).body)).toEqual({ status: 'ready', service: 'web-ssr' });
  }, 60_000);
});
