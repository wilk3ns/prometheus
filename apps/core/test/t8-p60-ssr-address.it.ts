import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/http/app.js';
import { ClientAddressGate } from '../src/http/client-address.js';
import { openHarness, type Harness } from './support/core-it.js';
import { createPki } from '../../../packages/serve/test/support/pki.js';

/**
 * [ENG-T8 P6-0 client address ruling, proof 7] The REAL web-public bundle behind the real `startWebSsr`, in front of the REAL core app under the production address rule. A wiki page the edge
 * gave an address for is a 200, because web-ssr forwards that address on every call it makes for the page; the same core call without the header is a 503 (the page shows web-ssr's 503
 * page). Control: an SSR that forwards nothing makes the page a 503 although the visitor had an address.
 */
const WEB_SSR = join(import.meta.dirname, '..', '..', 'web-ssr');
const BUNDLE = join(import.meta.dirname, '..', '..', 'web-public', 'dist', 'server', 'entry.mjs');
const HEADER = 'x-prom-client-ip';
const VISITOR = '203.0.113.9';

describe('[ENG-T8 P6-0][proof 7] web-ssr forwards the visitor address, core refuses a call without it', () => {
  let h: Harness;
  let core: ServerType;
  let corePort = 0;
  let dir = '';
  let ca = '';
  let cert = '';
  let key = '';
  let child: ChildProcess | undefined;
  const seen: { path: string; address: string | undefined }[] = [];

  beforeAll(async () => {
    h = await openHarness();
    const gate = new ClientAddressGate({ source: 'header', header: HEADER, required: true }, () => undefined);
    const { fetch } = buildApp({ ...h.runtime, clientAddress: gate });
    core = serve({
      fetch: (request, ...rest) => {
        seen.push({ path: new URL(request.url).pathname, address: request.headers.get(HEADER) ?? undefined });
        return fetch(request, ...rest);
      },
      port: 0,
      hostname: '127.0.0.1',
    });
    await new Promise<void>((resolve) => core.once('listening', resolve));
    corePort = (core.address() as { port: number }).port;
    dir = mkdtempSync(join(tmpdir(), 'prom-p60-ssr-'));
    const pki = createPki(dir, 'stack');
    const leaf = pki.leaf('web-ssr', ['web-ssr'], 2);
    cert = leaf.cert;
    key = leaf.key;
    ca = readFileSync(pki.caPem, 'utf8');
  });
  afterEach(() => {
    child?.kill();
    child = undefined;
    seen.length = 0;
  });
  afterAll(async () => {
    core?.close();
    rmSync(dir, { recursive: true, force: true });
    await h?.close();
  });

  async function startSsr(env: Record<string, string>): Promise<number> {
    const proc = spawn(
      process.execPath,
      ['--import', 'tsx', join(WEB_SSR, 'test', 'support', 'ssr-child.ts')],
      {
        cwd: WEB_SSR,
        env: {
          PATH: process.env['PATH'] ?? '',
          SystemRoot: process.env['SystemRoot'] ?? '',
          SSR_CERT: cert,
          SSR_KEY: key,
          SSR_BUNDLE: BUNDLE,
          SSR_PORT: '0',
          SSR_PLAIN_ORIGIN: '1',
          PUBLIC_SITE_ORIGIN: 'https://prometheusedu.eu',
          WIKI_API_ORIGIN: `http://127.0.0.1:${String(corePort)}`,
          ...env,
        },
      },
    );
    child = proc;
    let buffer = '';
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
      proc.once('close', (code) => reject(new Error(`the SSR child ended with ${String(code)}`)));
    });
  }

  const page = (port: number, headers: Record<string, string>): Promise<number> =>
    new Promise((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: '/az/wiki/', ca, servername: 'web-ssr', headers, agent: false },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });

  it('a page the edge gave an address for is 200 and every call core saw carried that address', async () => {
    const port = await startSsr({ CLIENT_IP_HEADER: HEADER });
    expect(await page(port, { [HEADER]: VISITOR })).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) expect(call.address, call.path).toBe(VISITOR);
  }, 90_000);

  it('the same page without the header is a 503 (a fresh process: the API cache of the first would answer without a core call), and so is a direct call to core; with the header the direct call is 200', async () => {
    const port = await startSsr({ CLIENT_IP_HEADER: HEADER });
    expect(await page(port, {})).toBe(503);
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) expect(call.address, call.path).toBeUndefined();
    const countries = `http://127.0.0.1:${String(corePort)}/api/v1/wiki/countries`;
    expect((await fetch(countries)).status).toBe(503);
    expect((await fetch(countries, { headers: { [HEADER]: VISITOR } })).status).toBe(200);
  }, 90_000);
});
