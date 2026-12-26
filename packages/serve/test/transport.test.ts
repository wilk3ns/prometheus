import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type TLSSocket } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  fetchApp,
  nodeApp,
  plainHttp,
  startManagedServer,
  tlsOnly,
  validateListenerTls,
  type ListenerTls,
  type ManagedServer,
  type Transport,
} from '../src/index.js';
import { createPki, type Pki } from './support/pki.js';

/**
 * [P5b-4a ruling 2] the production transport is TLS only: a plain HTTP request to it does not reach the app, TLS 1.2 and 1.3 do, a client that does not trust the certificate (another CA, a wrong name)
 * is refused by ITS side. The same app on `plainHttp` is the control of the first row: the request that fails on TLS passes there. `nodeApp` and `fetchApp` serve the same way.
 */
let dir = '';
let pki: Pki;
let otherPki: Pki;
let tls: ListenerTls;
let ca: string;
const started: ManagedServer[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'prom-serve-transport-'));
  pki = createPki(dir, 'stack');
  otherPki = createPki(dir, 'rogue');
  const leaf = pki.leaf('core', ['core'], 2);
  tls = validateListenerTls({
    cert: readFileSync(leaf.cert, 'utf8'),
    key: readFileSync(leaf.key, 'utf8'),
    serviceName: 'core',
    now: new Date(),
  });
  ca = readFileSync(pki.caPem, 'utf8');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(async () => {
  for (const s of started.splice(0)) await s.shutdown('test-cleanup');
});

const boot = async (transport: Transport, app = fetchApp(() => new Response('app'))) => {
  const server = await startManagedServer({
    service: 'core',
    app,
    transport,
    port: 0,
    hostname: '127.0.0.1',
    checks: [],
    jobs: [],
    closeRuntime: () => Promise.resolve(),
    log: () => undefined,
    drainDeadlineMs: 10_000,
  });
  started.push(server);
  return server;
};

const getPlain = (port: number, path: string): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.setTimeout(3_000, () => req.destroy(new Error('timeout')));
    req.end();
  });

const getTls = (
  port: number,
  path: string,
  options: { readonly ca: string; readonly servername: string },
): Promise<{ status: number; body: string; protocol: string | null }> =>
  new Promise((resolve, reject) => {
    const req = httpsRequest(
      { host: '127.0.0.1', port, path, agent: false, ca: options.ca, servername: options.servername },
      (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body,
            protocol: (res.socket as TLSSocket).getProtocol(),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });

describe('[P5b-4a] TLS-only listener', () => {
  it('CONTROL: the same app over plain HTTP answers (so the failure below is the transport)', async () => {
    const server = await boot(plainHttp);
    expect((await getPlain(server.port, '/anything')).body).toBe('app');
  });

  it('plain HTTP to the TLS listener does not reach the app; the same request over TLS does', async () => {
    const server = await boot(tlsOnly(tls));
    await expect(getPlain(server.port, '/anything')).rejects.toThrow();
    const ok = await getTls(server.port, '/anything', { ca, servername: 'core' });
    expect(ok).toMatchObject({ status: 200, body: 'app' });
    expect(['TLSv1.2', 'TLSv1.3']).toContain(ok.protocol);
  });

  it('/readyz is served over TLS too', async () => {
    const server = await boot(tlsOnly(tls));
    const ready = await getTls(server.port, '/readyz', { ca, servername: 'core' });
    expect(ready.status).toBe(200);
    expect(JSON.parse(ready.body)).toEqual({ status: 'ready', service: 'core' });
  });

  it('a client that trusts another CA, or expects another name, is refused on its side', async () => {
    const server = await boot(tlsOnly(tls));
    const rogueCa = readFileSync(otherPki.caPem, 'utf8');
    await expect(getTls(server.port, '/', { ca: rogueCa, servername: 'core' })).rejects.toThrow(
      /unable to verify|self-signed|certificate/i,
    );
    await expect(getTls(server.port, '/', { ca, servername: 'ops-api' })).rejects.toThrow(
      /altnames|does not match|Hostname/i,
    );
  });

  it('TLS 1.1 and older are refused by the server; TLS 1.2 is accepted', async () => {
    const server = await boot(tlsOnly(tls));
    const handshake = (version: 'TLSv1' | 'TLSv1.1' | 'TLSv1.2'): Promise<string | null> =>
      new Promise((resolve, reject) => {
        const socket = connect({
          host: '127.0.0.1',
          port: server.port,
          ca,
          servername: 'core',
          minVersion: version,
          maxVersion: version,
          ciphers: 'DEFAULT@SECLEVEL=0',
        });
        socket.once('secureConnect', () => {
          const protocol = socket.getProtocol();
          socket.destroy();
          resolve(protocol);
        });
        socket.once('error', reject);
      });
    expect(await handshake('TLSv1.2')).toBe('TLSv1.2');
    await expect(handshake('TLSv1.1')).rejects.toThrow();
    await expect(handshake('TLSv1')).rejects.toThrow();
  });

  it('CONTROL: a server that allows old versions DOES complete a TLS 1.1 handshake with the same client (so the row above measures the server)', async () => {
    const lax = createHttpsServer(
      { ...tls, minVersion: 'TLSv1', ciphers: 'DEFAULT@SECLEVEL=0' },
      (_req, res) => res.end('x'),
    );
    await new Promise<void>((resolve) => lax.listen(0, '127.0.0.1', resolve));
    const port = (lax.address() as { port: number }).port;
    try {
      const protocol = await new Promise<string | null>((resolve, reject) => {
        const socket = connect({
          host: '127.0.0.1',
          port,
          ca,
          servername: 'core',
          minVersion: 'TLSv1.1',
          maxVersion: 'TLSv1.1',
          ciphers: 'DEFAULT@SECLEVEL=0',
        });
        socket.once('secureConnect', () => {
          const negotiated = socket.getProtocol();
          socket.destroy();
          resolve(negotiated);
        });
        socket.once('error', reject);
      });
      expect(protocol).toBe('TLSv1.1');
    } finally {
      lax.close();
    }
  });

  it('a Node request listener (the Astro handler) is served the same way, on TLS', async () => {
    const server = await boot(
      tlsOnly(tls),
      nodeApp((req, res) => {
        res.setHeader('content-type', 'text/plain');
        res.end(`node ${req.url ?? ''}`);
      }),
    );
    const ok = await getTls(server.port, '/wiki/x', { ca, servername: 'core' });
    expect(ok).toMatchObject({ status: 200, body: 'node /wiki/x' });
  });
});
