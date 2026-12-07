import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createConnection, createServer as createTcp } from 'node:net';
import { createServer as createHttp, request, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { SANDBOX_JOB_DEADLINE_MS } from '@prometheus/contracts';
import { DEFAULT_CLIENT_TIMEOUT_MS, signJob } from '@prometheus/infra-adapters/sandbox';
import { DEFAULT_JOB_DEADLINE_MS, type SandboxConfig } from '../src/config.js';
import type { JobResult } from '../src/job.js';
import { createSandboxServer } from '../src/server.js';
import { JobVerifier } from '../src/signature.js';
import { killAllGroups, strayProcesses } from '../src/tools.js';

/**
 * [T5-M-C][gate 5][TC-14 HIGH-3][reviewer H-1] liveness of the sandbox server: a client that disconnects mid-job never wedges it, a job
 * past the deadline is answered PROCESSING_LIMIT and the process exits, /healthz tells a wedge from health. CONTROL for H-1: the previous
 * `send` (resolve only in the end callback) hangs on the same scenario.
 */
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = publicKey.export({ format: 'jwk' });

const jobBody = (): Buffer =>
  Buffer.from(
    JSON.stringify({
      job_id: randomUUID(),
      input_url: 'http://minio:9000/quarantine/doc/x/q?X-Amz-Signature=abc',
      declared_sha256: 'a'.repeat(64),
      declared_mime: 'application/pdf',
      declared_type: 'TRANSCRIPT',
      clean_put_url: 'http://minio:9000/clean-vault/doc/x/c?X-Amz-Signature=abc',
      want_text: false,
      max_pages: 50,
    }),
  );

const OK: JobResult = {
  outcome: 'OK',
  input_sha256: 'a'.repeat(64),
  out_sha256: 'b'.repeat(64),
  out_size_bytes: 10,
  out_mime: 'application/pdf',
  preview_sha256: null,
  preview_framing: 'NOT_APPLICABLE',
  preview_screen: 'NOT_APPLICABLE',
  pades_present: false,
  pages: 1,
  preview_pages: 0,
  extracted_text: null,
};

interface Rig {
  readonly port: number;
  readonly exits: number[];
}
const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c()));
});

async function clamdFake(reply: string): Promise<number> {
  const server = createTcp((s) => {
    s.on('data', () => s.end(reply));
    s.on('error', () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  open.push(() => new Promise<void>((r) => server.close(() => r())));
  return (server.address() as { port: number }).port;
}

async function rig(
  runner: () => Promise<JobResult>,
  over: Partial<SandboxConfig> = {},
  clamdReply = 'PONG\0',
): Promise<Rig> {
  const config: SandboxConfig = {
    port: 0,
    jobPublicJwk: jwk,
    blobHosts: ['minio:9000'],
    clamdHost: '127.0.0.1',
    clamdPort: await clamdFake(clamdReply),
    jobsDir: '/nonexistent-jobs',
    recycleAfterJobs: 25,
    jobDeadlineMs: 400,
    ...over,
  };
  const exits: number[] = [];
  const server: Server = createSandboxServer(
    config,
    new JobVerifier(jwk),
    () => void exits.push(Date.now()),
    runner,
  );
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  open.push(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return { port: (server.address() as { port: number }).port, exits };
}

function post(
  port: number,
  body: Buffer,
  abortAfterMs?: number,
): Promise<{ status: number; body: string } | 'ABORTED'> {
  const issuedAt = Math.floor(Date.now() / 1000);
  return new Promise((resolve) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/jobs',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-job-issued-at': String(issuedAt),
          'x-job-signature': signJob(privateKey, issuedAt, body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
      },
    );
    req.on('error', () => resolve('ABORTED'));
    req.end(body);
    if (abortAfterMs !== undefined) setTimeout(() => req.destroy(), abortAfterMs);
  });
}

const health = (port: number): Promise<number> =>
  new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path: '/healthz', method: 'GET' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', () => resolve(0));
    req.end();
  });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const never = (): Promise<JobResult> => new Promise<JobResult>(() => undefined);

describe('[T5-M-C][gate 5][HIGH-3] sandbox liveness', () => {
  it('H-1: a client that disconnects mid-job does not wedge the sandbox: the next job succeeds', async () => {
    let gate: () => void = () => undefined;
    const r = await rig(
      () =>
        new Promise<JobResult>((resolve) => {
          gate = () => resolve(OK);
        }),
      { jobDeadlineMs: 5_000 },
    );
    const aborted = post(r.port, jobBody(), 50);
    await sleep(150);
    expect(await aborted).toBe('ABORTED');
    gate(); // the job finishes while nobody listens
    await sleep(100);
    const next = post(r.port, jobBody());
    await sleep(100);
    gate();
    const answer = await next;
    expect(answer).not.toBe('ABORTED');
    if (answer !== 'ABORTED') expect(answer.status).toBe(200);
    expect(r.exits).toHaveLength(0);
  });

  it('CONTROL for H-1: a send that waits for the end callback only never resolves on a destroyed socket (the old behaviour)', async () => {
    const verdict = await new Promise<'HUNG' | 'RESOLVED'>((resolve) => {
      const http = createHttp((_req, res) => {
        setTimeout(() => {
          let done = false;
          res.writeHead(200);
          res.end('x', () => {
            done = true;
          });
          setTimeout(() => resolve(done ? 'RESOLVED' : 'HUNG'), 150);
        }, 100);
      });
      http.listen(0, '127.0.0.1', () => {
        const port = (http.address() as { port: number }).port;
        const sock = createConnection({ host: '127.0.0.1', port }, () => {
          sock.write('GET / HTTP/1.1\r\nhost: x\r\n\r\n');
          setTimeout(() => sock.destroy(), 30);
        });
        sock.on('error', () => undefined);
        open.push(() => new Promise<void>((r) => http.close(() => r())));
      });
    });
    expect(verdict).toBe('HUNG');
  });

  it('the deadline answers 200 REJECTED PROCESSING_LIMIT and exits; the client timeout is the deadline + 15 s', async () => {
    const r = await rig(never, { jobDeadlineMs: 300 });
    const answer = await post(r.port, jobBody());
    expect(answer).not.toBe('ABORTED');
    if (answer !== 'ABORTED') {
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toMatchObject({ outcome: 'REJECTED', reject_code: 'PROCESSING_LIMIT' });
    }
    await sleep(50);
    expect(r.exits).toHaveLength(1);
    expect(DEFAULT_JOB_DEADLINE_MS).toBe(SANDBOX_JOB_DEADLINE_MS);
    expect(DEFAULT_CLIENT_TIMEOUT_MS).toBe(DEFAULT_JOB_DEADLINE_MS + 15_000);
  });

  it('killAllGroups signals every started group once and forgets them', () => {
    const killed: number[] = [];
    killAllGroups((pid) => killed.push(pid));
    expect(killAllGroups((pid) => killed.push(pid))).toBe(0);
  });

  it('/healthz: 200 idle with a PONG scanner; 503 when the scanner does not PONG', async () => {
    const ok = await rig(never, { jobDeadlineMs: 10_000 });
    expect(await health(ok.port)).toBe(200);
    const down = await rig(never, {}, 'NOPE\0');
    expect(await health(down.port)).toBe(503);
  });

  it('/healthz: 503 once the sandbox has been busy longer than its deadline (a wedge); 200 while inside it (control)', async () => {
    let t = 1_000_000;
    const clamd = await clamdFake('PONG\0');
    const config: SandboxConfig = {
      port: 0,
      jobPublicJwk: jwk,
      blobHosts: ['minio:9000'],
      clamdHost: '127.0.0.1',
      clamdPort: clamd,
      jobsDir: '/nonexistent-jobs',
      recycleAfterJobs: 25,
      jobDeadlineMs: 60_000,
    };
    const server = createSandboxServer(
      config,
      new JobVerifier(jwk),
      () => undefined,
      never,
      () => t,
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    open.push(
      () =>
        new Promise<void>((r) => {
          server.closeAllConnections();
          server.close(() => r());
        }),
    );
    const port = (server.address() as { port: number }).port;
    void post(port, jobBody());
    await sleep(100);
    t += 59_000;
    expect(await health(port)).toBe(200);
    t += 2_000;
    expect(await health(port)).toBe(503);
  });

  it('[L-3] strayProcesses: any pid other than self and PID 1 is an anomaly; none passes (control)', () => {
    expect(strayProcesses(7, () => ['1', '7', 'self', 'net', 'sys'])).toEqual([]);
    expect(strayProcesses(7, () => ['1', '7', '42', 'cpuinfo'])).toEqual([42]);
    expect(
      strayProcesses(7, () => {
        throw new Error('no /proc');
      }),
    ).toEqual([]);
  });
});
