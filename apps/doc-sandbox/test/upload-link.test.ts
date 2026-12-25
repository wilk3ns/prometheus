import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttp, type IncomingHttpHeaders, type Server } from 'node:http';
import { createServer as createTcp, type AddressInfo, type Server as TcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signJob } from '@prometheus/infra-adapters/sandbox';
import { BlobFailure, upload } from '../src/blob.js';
import type { SandboxConfig } from '../src/config.js';
import { type JobRequest, type JobResult, runJob } from '../src/job.js';
import { encodePng } from '../src/png.js';
import type { PutHeaders } from '../src/put-headers.js';
import { createSandboxServer } from '../src/server.js';
import { JobVerifier } from '../src/signature.js';

/**
 * [ADR-S-T8-17] a whole sandbox job (real parser, real re-encoding, real HTTP client) against two stand-ins of an object store: one enforces what Azure's Put Blob documents, the other asks for nothing, as S3
 * does. That a real account behaves like the first one is for the cutover preflight to show.
 */
interface Put {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
}

const dir = mkdtempSync(join(tmpdir(), 'sbx-link-'));
const source = encodePng({ width: 300, height: 420, data: Buffer.alloc(300 * 420 * 4, 0x80) });
const puts: Put[] = [];
const stored = new Map<string, Buffer>();
let store: Server;
let clamd: TcpServer;
let host = '';
let config: SandboxConfig;

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = publicKey.export({ format: 'jwk' });
const portOf = (server: { address(): unknown }): number => (server.address() as AddressInfo).port;

beforeAll(async () => {
  // /azure/*: Put Blob refuses a request without the blob type. /s3/*: any PUT is stored. /moved/*: a redirect.
  store = createHttp((req, res) => {
    const path = req.url ?? '/';
    if (req.method === 'GET') {
      res.writeHead(200).end(source);
      return;
    }
    puts.push({ path, headers: req.headers });
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      if (path.startsWith('/moved/')) {
        res.writeHead(307, { location: `http://${host}/s3/elsewhere` }).end();
        return;
      }
      if (path.startsWith('/azure/') && req.headers['x-ms-blob-type'] !== 'BlockBlob') {
        res.writeHead(400).end();
        return;
      }
      stored.set(path, Buffer.concat(parts));
      res.writeHead(201).end();
    });
  });
  await new Promise<void>((r) => store.listen(0, '127.0.0.1', r));
  host = `localhost:${String(portOf(store))}`;
  clamd = createTcp((socket) => {
    let tail = Buffer.alloc(0);
    socket.on('error', () => undefined);
    socket.on('data', (d: Buffer) => {
      tail = Buffer.concat([tail, d]).subarray(-4);
      if (tail.length === 4 && tail.readUInt32BE(0) === 0) socket.end('stream: OK\0');
    });
  });
  await new Promise<void>((r) => clamd.listen(0, '127.0.0.1', r));
  config = {
    port: 0,
    jobPublicJwk: jwk,
    blobHosts: [host],
    clamdHost: '127.0.0.1',
    clamdPort: portOf(clamd),
    jobsDir: dir,
    recycleAfterJobs: 25,
    jobDeadlineMs: 5_000,
  };
});
afterAll(() => {
  store.closeAllConnections();
  store.close();
  clamd.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  puts.length = 0;
  stored.clear();
});

const BLOB = { 'x-ms-blob-type': 'BlockBlob' } as const;
const JPEG = { 'content-type': 'image/jpeg' } as const;
const run = (vendor: string, clean: PutHeaders, preview: PutHeaders): Promise<JobResult> => {
  const job: JobRequest = {
    job_id: randomUUID(),
    input_url: `http://${host}/in`,
    declared_sha256: createHash('sha256').update(source).digest('hex'),
    declared_mime: 'image/png',
    declared_type: 'TRANSCRIPT',
    clean_put: { url: `http://${host}/${vendor}/clean`, headers: clean },
    preview_put: { url: `http://${host}/${vendor}/preview`, headers: preview },
    want_text: false,
    max_pages: 1,
  };
  return runJob(config, job);
};
/** What the job asked the store for, without what Node's client writes on every request. */
const own = ({ headers }: Put): IncomingHttpHeaders =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => name !== 'host' && name !== 'connection'));

describe('[ADR-S-T8-17] the sandbox sends exactly the headers of the link', () => {
  it('a store that enforces the Put Blob header takes both results; nothing else is sent with them', async () => {
    const result = await run('azure', BLOB, { ...JPEG, ...BLOB });
    expect(result).toMatchObject({ outcome: 'OK', out_mime: 'image/png', preview_pages: 1 });
    const size = (path: string): string => String(stored.get(path)?.length);
    expect(puts.map(own)).toEqual([
      { ...BLOB, 'content-length': size('/azure/clean') },
      { ...JPEG, ...BLOB, 'content-length': size('/azure/preview') },
    ]);
  });

  it('a store that needs nothing gets nothing but the type its preview link signed', async () => {
    expect(await run('s3', {}, JPEG)).toMatchObject({ outcome: 'OK', preview_pages: 1 });
    expect(puts.map((p) => Object.keys(own(p)).sort())).toEqual([
      ['content-length'],
      ['content-length', 'content-type'],
    ]);
  });

  it('FAILING CONTROL, the halted defect: the old call shape (length, and a type for the preview) is refused with a 400 and stores nothing', async () => {
    await expect(run('azure', {}, JPEG)).rejects.toThrow(/object store answered 400/);
    await expect(
      upload({ url: `http://${host}/azure/preview`, headers: JPEG }, Buffer.from('x'), [host]),
    ).rejects.toThrow(/object store answered 400/);
    expect(stored.size).toBe(0);
  });

  it.each([
    ['the preview link is for a PDF', {}, { 'content-type': 'application/pdf' }],
    ['the clean link is for another image type', JPEG, JPEG],
  ] as const)('%s: BlobFailure before any request leaves', async (_name, clean, preview) => {
    await expect(run('s3', clean, preview)).rejects.toBeInstanceOf(BlobFailure);
    expect(puts).toEqual([]);
  });

  it('CONTROL: a clean link labelled with the produced type is used', async () => {
    expect(await run('s3', { 'content-type': 'image/png' }, JPEG)).toMatchObject({ outcome: 'OK' });
    expect(puts[0]?.headers['content-type']).toBe('image/png');
  });

  it('a redirect is a failure and is not followed', async () => {
    await expect(
      upload({ url: `http://${host}/moved/a`, headers: BLOB }, Buffer.from('x'), [host]),
    ).rejects.toThrow(/object store answered 307/);
    expect(puts.map((p) => p.path)).toEqual(['/moved/a']);
  });
});

describe('[ADR-S-T8-17] over HTTP: the signature covers the headers, and a refused header refuses the job', () => {
  const ran: JobRequest[] = [];
  let server: Server;
  beforeAll(async () => {
    server = createSandboxServer(
      config,
      new JobVerifier(jwk),
      () => undefined,
      (_config, job) => {
        ran.push(job);
        return Promise.resolve({ outcome: 'REJECTED', reject_code: 'INFECTED', input_sha256: null });
      },
      Date.now,
      () => [],
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  beforeEach(() => void (ran.length = 0));

  const envelope = (headers: unknown): Buffer =>
    Buffer.from(
      JSON.stringify({
        job_id: randomUUID(),
        input_url: `http://${host}/in`,
        declared_sha256: 'a'.repeat(64),
        declared_mime: 'image/png',
        declared_type: 'TRANSCRIPT',
        clean_put_url: `http://${host}/s3/clean`,
        clean_put_headers: headers,
        want_text: false,
        max_pages: 1,
      }),
    );
  const post = async (sent: Buffer, signed = sent): Promise<{ status: number; body: unknown }> => {
    const at = Math.floor(Date.now() / 1000);
    const res = await fetch(`http://127.0.0.1:${String(portOf(server))}/v1/jobs`, {
      method: 'POST',
      headers: { 'x-job-issued-at': String(at), 'x-job-signature': signJob(privateKey, at, signed) },
      body: new Uint8Array(sent),
    });
    return { status: res.status, body: await res.json() };
  };

  it('headers altered after signing: 401 and no job (control: the signed body runs with them)', async () => {
    const signed = envelope({ 'content-type': 'image/png' });
    const altered = Buffer.from(
      signed.toString().replace('"content-type":"image/png"', '"x-ms-blob-type":"BlockBlob"'),
    );
    expect(altered.equals(signed)).toBe(false);
    expect(await post(altered, signed)).toMatchObject({ status: 401, body: { reason: 'BAD_SIGNATURE' } });
    expect(ran).toEqual([]);
    expect((await post(signed)).status).toBe(200);
    expect(ran[0]?.clean_put.headers).toEqual({ 'content-type': 'image/png' });
  });

  it('a well signed job that names another header is 400 VALIDATION_FAILED and does not run', async () => {
    const refused = await post(
      envelope({ 'x-ms-blob-type': 'BlockBlob', 'x-ms-copy-source': 'https://a.example' }),
    );
    expect(refused).toEqual({ status: 400, body: { code: 'VALIDATION_FAILED' } });
    expect(ran).toEqual([]);
  });
});
