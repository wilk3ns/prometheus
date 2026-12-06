import { createServer as createHttp, type Server } from 'node:http';
import { createServer as createTcp, type Server as TcpServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BlobFailure, download, TooLarge, upload } from '../src/blob.js';
import { scan, ScanFailure } from '../src/clamd.js';

/** [T5-M-C][gate 5] the sandbox's two I/O edges against local fakes: the guarded blob client and the clamd INSTREAM client. */
const dir = mkdtempSync(join(tmpdir(), 'sbx-io-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('[T5-M-C] blob client: host allowlist and byte cap', () => {
  let http: Server;
  let port = 0;
  const seen: Array<{ method: string; length: number; type: string | undefined }> = [];
  beforeAll(async () => {
    http = createHttp((req, res) => {
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          seen.push({
            method: 'PUT',
            length: Buffer.concat(chunks).length,
            type: req.headers['content-type'],
          });
          res.writeHead(200).end();
        });
        return;
      }
      if (req.url === '/big') {
        res.writeHead(200, { 'content-length': 2_000 }).end(Buffer.alloc(2_000, 1));
        return;
      }
      if (req.url === '/streamed-big') {
        res.writeHead(200);
        res.write(Buffer.alloc(900, 1));
        setTimeout(() => res.end(Buffer.alloc(900, 1)), 20);
        return;
      }
      res.writeHead(req.url === '/missing' ? 404 : 200).end('hello');
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    port = (http.address() as { port: number }).port;
  });
  afterAll(() => http.close());

  it('downloads under the cap and hashes what it wrote', async () => {
    const out = join(dir, 'a');
    const r = await download(`http://127.0.0.1:${port}/ok`, out, 100, ['127.0.0.1']);
    expect(r.bytes).toBe(5);
    expect(r.sha256).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
    expect(readFileSync(out, 'utf8')).toBe('hello');
  });

  it('refuses a declared length and a streamed length above the cap (TooLarge), and a non-200 (BlobFailure)', async () => {
    await expect(
      download(`http://127.0.0.1:${port}/big`, join(dir, 'b'), 1_000, ['127.0.0.1']),
    ).rejects.toBeInstanceOf(TooLarge);
    await expect(
      download(`http://127.0.0.1:${port}/streamed-big`, join(dir, 'c'), 1_000, ['127.0.0.1']),
    ).rejects.toBeInstanceOf(TooLarge);
    await expect(
      download(`http://127.0.0.1:${port}/missing`, join(dir, 'd'), 1_000, ['127.0.0.1']),
    ).rejects.toBeInstanceOf(BlobFailure);
  });

  it('a host outside the allowlist never resolves, so no socket is opened; the allowed host does (control)', async () => {
    await expect(download(`http://example.com/x`, join(dir, 'e'), 100, ['minio'])).rejects.toThrow(
      /not allowed|ENOTFOUND/,
    );
    await expect(download(`http://localhost:${port}/ok`, join(dir, 'f'), 100, ['minio'])).rejects.toThrow(
      /not allowed|ENOTFOUND/,
    );
    await expect(
      download(`http://127.0.0.1:${port}/ok`, join(dir, 'g'), 100, ['127.0.0.1']),
    ).resolves.toMatchObject({ bytes: 5 });
  });

  it('upload PUTs the exact bytes with the declared content type', async () => {
    await upload(`http://127.0.0.1:${port}/put`, Buffer.from('abcdef'), 'image/jpeg', ['127.0.0.1']);
    expect(seen.at(-1)).toEqual({ method: 'PUT', length: 6, type: 'image/jpeg' });
    await upload(`http://127.0.0.1:${port}/put`, Buffer.from('xy'), undefined, ['127.0.0.1']);
    expect(seen.at(-1)?.type).toBeUndefined();
  });
});

describe('[T5-M-C] clamd INSTREAM client', () => {
  const file = join(dir, 'sample');
  writeFileSync(file, Buffer.alloc(200_000, 7));
  const serve = async (
    reply: string,
  ): Promise<{ server: TcpServer; port: number; received: () => number }> => {
    let total = 0;
    const server = createTcp((socket) => {
      let buffer = Buffer.alloc(0);
      let handshaken = false;
      socket.on('data', (d: Buffer) => {
        buffer = Buffer.concat([buffer, d]);
        if (!handshaken && buffer.length >= 10) {
          expect(buffer.subarray(0, 10).toString('latin1')).toBe('zINSTREAM\0');
          buffer = buffer.subarray(10);
          handshaken = true;
        }
        while (handshaken && buffer.length >= 4) {
          const n = buffer.readUInt32BE(0);
          if (n === 0) {
            socket.end(`${reply}\0`);
            return;
          }
          if (buffer.length < 4 + n) break;
          total += n;
          buffer = buffer.subarray(4 + n);
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { server, port: (server.address() as { port: number }).port, received: () => total };
  };

  it('stream: OK -> CLEAN, the whole file was streamed in length-prefixed chunks', async () => {
    const f = await serve('stream: OK');
    expect(await scan('127.0.0.1', f.port, file)).toBe('CLEAN');
    expect(f.received()).toBe(200_000);
    f.server.close();
  });

  it('stream: <signature> FOUND -> INFECTED', async () => {
    const f = await serve('stream: Eicar-Signature FOUND');
    expect(await scan('127.0.0.1', f.port, file)).toBe('INFECTED');
    f.server.close();
  });

  it.each(['stream: INSTREAM size limit exceeded. ERROR', 'garbage', ''])(
    'any other reply (%j) fails CLOSED',
    async (reply) => {
      const f = await serve(reply);
      await expect(scan('127.0.0.1', f.port, file)).rejects.toBeInstanceOf(ScanFailure);
      f.server.close();
    },
  );

  it('an unreachable scanner fails closed', async () => {
    await expect(scan('127.0.0.1', 1, file, 2_000)).rejects.toBeInstanceOf(ScanFailure);
  });
});
