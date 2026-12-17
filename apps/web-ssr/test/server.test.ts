import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { plainHttp, type ManagedServer } from '@prometheus/serve';
import { loadBundleHandler, startWebSsr, wrapHandler } from '../src/server.js';
import type { WebSsrConfig } from '../src/config.js';

/**
 * [P5b-4a ruling 1] The wrapper around the adapter's bundle: the bundle is imported with its OWN server disabled (`ASTRO_NODE_AUTOSTART=disabled`, set before the import), `/healthz` is answered here,
 * `/readyz` by the managed server, everything else by the bundle's handler; a bundle that exports no handler is refused. Plain HTTP is used here only to keep the unit small: the TLS listener is
 * proved by `real-bundle.test.ts` and `packages/serve`.
 */
let dir = '';
const started: ManagedServer[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'prom-ssr-bundle-'));
  writeFileSync(
    join(dir, 'ok.mjs'),
    "export const autostart = process.env.ASTRO_NODE_AUTOSTART;\nexport const handler = (req, res) => { res.setHeader('content-type', 'text/plain'); res.end('page ' + req.url); };\n",
  );
  writeFileSync(join(dir, 'empty.mjs'), 'export const nothing = 1;\n');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(async () => {
  for (const s of started.splice(0)) await s.shutdown('test-cleanup');
});

const config = (port: number): WebSsrConfig => ({
  profile: 'self-hosted',
  port,
  siteOrigin: 'https://prometheusedu.eu',
  wikiApiOrigin: 'https://core:8787',
  clientIpHeader: 'x-prom-client-ip',
  secrets: { kind: 'dir', dir: '/run/prometheus/secrets' },
  bindAddress: '127.0.0.1',
});

const get = (port: number, path: string): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });

describe('[P5b-4a] the SSR wrapper', () => {
  it('imports the bundle with the adapter autostart DISABLED and returns its handler', async () => {
    delete process.env['ASTRO_NODE_AUTOSTART'];
    await loadBundleHandler(pathToFileURL(join(dir, 'ok.mjs')));
    expect(process.env['ASTRO_NODE_AUTOSTART']).toBe('disabled');
    const seenByBundle = (await import(pathToFileURL(join(dir, 'ok.mjs')).href)) as { autostart: string };
    expect(seenByBundle.autostart).toBe('disabled');
  });

  it('a bundle that exports no handler is refused', async () => {
    await expect(loadBundleHandler(pathToFileURL(join(dir, 'empty.mjs')))).rejects.toThrow(/no handler/);
  });

  it('/healthz is answered by the wrapper, /readyz by the managed server, every other path by the bundle', async () => {
    const server = await startWebSsr({
      config: config(0),
      bundle: pathToFileURL(join(dir, 'ok.mjs')),
      transport: plainHttp,
      hostname: '127.0.0.1',
      log: () => undefined,
    });
    started.push(server);
    expect(await get(server.port, '/healthz')).toEqual({
      status: 200,
      body: '{"status":"ok","service":"web-ssr"}',
    });
    expect(JSON.parse((await get(server.port, '/readyz')).body)).toEqual({
      status: 'ready',
      service: 'web-ssr',
    });
    expect(await get(server.port, '/az/wiki/x?y=1')).toEqual({ status: 200, body: 'page /az/wiki/x?y=1' });
  });

  it('CONTROL: a POST to /healthz is not liveness (the bundle answers it)', async () => {
    const calls: string[] = [];
    const handler = wrapHandler((req, res) => {
      calls.push(`${req.method ?? ''} ${req.url ?? ''}`);
      res.end('bundle');
    });
    const fake = { method: 'POST', url: '/healthz' } as Parameters<typeof handler>[0];
    const ended: string[] = [];
    const response = { end: (b: string) => ended.push(b) } as unknown as Parameters<typeof handler>[1];
    await handler(fake, response);
    expect(calls).toEqual(['POST /healthz']);
    expect(ended).toEqual(['bundle']);
  });
});
