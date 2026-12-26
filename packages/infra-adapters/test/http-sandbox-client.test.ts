import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { SandboxJobRequest } from '@prometheus/contracts';
import { SandboxBusyError, SandboxJobFailedError, SandboxUnavailableError } from '@prometheus/infra-ports';
import { DEFAULT_CLIENT_TIMEOUT_MS, HttpSandboxClient } from '../sandbox/index.js';

/**
 * [T5-M-C][TC-14 HIGH-3] what the core client blames on the DOCUMENT: only a sandbox that answered its health probe and then answered 500,
 * dropped the connection or outlasted the call. A sandbox that is not healthy (restarting, scanner down) or refuses connections is
 * "unavailable": the durable step waits and retries without counting a strike against the document.
 */
const key = JSON.stringify(
  generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }),
);
const job = (): SandboxJobRequest => ({
  job_id: randomUUID(),
  input_url: 'http://minio:9000/quarantine/doc/x/q',
  declared_sha256: 'a'.repeat(64),
  declared_mime: 'application/pdf',
  declared_type: 'TRANSCRIPT',
  clean_put_url: 'http://minio:9000/clean-vault/doc/x/c',
  clean_put_headers: {},
  want_text: false,
  max_pages: 50,
});

const open: Server[] = [];
afterEach(async () => {
  await Promise.all(
    open.splice(0).map((s) => new Promise<void>((r) => (s.closeAllConnections(), s.close(() => r())))),
  );
});

async function sandbox(handler: { health: number; job: 'RESET' | 500 | 503 | 'OK' }): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(handler.health).end('{}');
      return;
    }
    if (handler.job === 'RESET') {
      req.socket.destroy();
      return;
    }
    if (handler.job === 'OK') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const sent = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { job_id: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            job_id: sent.job_id,
            outcome: 'REJECTED',
            reject_code: 'INFECTED',
            input_sha256: null,
            recycled: false,
          }),
        );
      });
      return;
    }
    res.writeHead(handler.job, { 'retry-after': '1' }).end('{}');
  });
  open.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

const attempt = (baseUrl: string): Promise<unknown> =>
  new HttpSandboxClient({ baseUrl, privateJwk: key }).runJob(job()).catch((e: unknown) => e);

describe('[T5-M-C][HIGH-3] HttpSandboxClient failure classification', () => {
  it('the client waits deadline + 15 s: it is still listening when the sandbox answers PROCESSING_LIMIT', () => {
    expect(DEFAULT_CLIENT_TIMEOUT_MS).toBe(120_000 + 15_000);
  });

  it('healthy then a dropped connection / a 500 is the DOCUMENT (SandboxJobFailedError)', async () => {
    expect(await attempt(await sandbox({ health: 200, job: 'RESET' }))).toBeInstanceOf(SandboxJobFailedError);
    expect(await attempt(await sandbox({ health: 200, job: 500 }))).toBeInstanceOf(SandboxJobFailedError);
  });

  it('CONTROL: an unhealthy sandbox, a refused connection and a busy answer are NOT the document', async () => {
    const unhealthy = await attempt(await sandbox({ health: 503, job: 'RESET' }));
    expect(unhealthy).toBeInstanceOf(SandboxUnavailableError);
    expect(unhealthy).not.toBeInstanceOf(SandboxJobFailedError);
    const refused = await attempt('http://127.0.0.1:1');
    expect(refused).toBeInstanceOf(SandboxUnavailableError);
    expect(refused).not.toBeInstanceOf(SandboxJobFailedError);
    expect(await attempt(await sandbox({ health: 200, job: 503 }))).toBeInstanceOf(SandboxBusyError);
  });

  it('a normal answer is parsed against the contract', async () => {
    expect(await attempt(await sandbox({ health: 200, job: 'OK' }))).toMatchObject({ outcome: 'REJECTED' });
  });
});
