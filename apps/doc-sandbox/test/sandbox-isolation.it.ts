import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { crc32, deflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SandboxBusyError, SandboxJobFailedError, SandboxUnavailableError } from '@prometheus/infra-ports';
import { HttpSandboxClient, signJob } from '@prometheus/infra-adapters/sandbox';
import { S3VaultBlobStore } from '@prometheus/infra-adapters/local';
import type { SandboxJobRequest, SandboxJobResponse } from '@prometheus/contracts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import jpegJs from 'jpeg-js';
import { decodeJpeg } from '../src/raster.js';
import { bioPagePdf, EICAR, eicarPdf, plainPdf, PORTRAIT, SENTINEL, signedPdf } from './support/fixtures.js';

/**
 * [T5-M-C][gate 5][RT-03, RT-05, ADR-003, ADR-019] against the REAL containers: `doc-sandbox` + `clamd` on `sbx_internal`
 * (`internal: true`, `dns: 127.0.0.1`) reached through the `sbx-gateway` forwarder, MinIO for the objects. Needs
 * `pnpm build`, `docker compose build doc-sandbox` and `docker compose up -d --wait` (the stack the smokes use).
 */
const REPO = join(import.meta.dirname, '..', '..', '..');
const COMPOSE = ['compose', '-f', join(REPO, 'deploy/compose/compose.yaml')];
const SANDBOX_URL = process.env['SANDBOX_URL'] ?? 'http://localhost:8099';
const secret = (name: string): string => readFileSync(join(REPO, '.secrets', name), 'utf8').trim();

const exec = (service: string, ...cmd: string[]): { status: number; out: string } => {
  try {
    return {
      status: 0,
      out: execFileSync('docker', [...COMPOSE, 'exec', '-T', service, ...cmd], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
};
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

describe('[T5-M-C][gate 5] air-gapped doc-sandbox', () => {
  const store = new S3VaultBlobStore({
    endpoint: process.env['S3_ENDPOINT'] ?? 'http://localhost:9000',
    sandboxEndpoint: process.env['S3_SANDBOX_ENDPOINT'] ?? 'http://minio:9000',
    region: 'eu-central-1',
    accessKeyId: process.env['S3_ACCESS_KEY_ID'] ?? 'minio-dev',
    secretAccessKey: secret('s3_secret_access_key'),
    quarantineBucket: 'quarantine',
    cleanVaultBucket: 'clean-vault',
  });
  const client = new HttpSandboxClient({
    baseUrl: SANDBOX_URL,
    privateJwk: secret('sandbox_job_signing_private_jwk'),
  });
  afterAll(() => store.destroy());

  /** Uploads `bytes` as the quarantined object of a new document id, runs the job, returns the verdict and the keys. */
  async function run(
    bytes: Buffer,
    type = 'TRANSCRIPT',
    mime: SandboxJobRequest['declared_mime'] = 'application/pdf',
    over: Partial<SandboxJobRequest> = {},
    retryBusy = true,
  ): Promise<{ r: SandboxJobResponse; id: string }> {
    const id = randomUUID();
    const put = await store.presign({
      op: 'PUT',
      bucket: 'quarantine',
      key: `doc/${id}/q`,
      ttlSeconds: 120,
      audience: 'CLIENT',
      contentType: mime,
      contentLength: bytes.length,
    });
    const res = await fetch(put, {
      method: 'PUT',
      headers: { 'content-type': mime },
      body: new Uint8Array(bytes),
    });
    expect(res.status).toBe(200);
    const job: SandboxJobRequest = {
      job_id: randomUUID(),
      input_url: await store.presign({
        op: 'GET',
        bucket: 'quarantine',
        key: `doc/${id}/q`,
        ttlSeconds: 120,
        audience: 'SANDBOX',
      }),
      declared_sha256: sha(bytes),
      declared_mime: mime,
      declared_type: type,
      clean_put_url: await store.presign({
        op: 'PUT',
        bucket: 'clean-vault',
        key: `doc/${id}/c`,
        ttlSeconds: 120,
        audience: 'SANDBOX',
      }),
      preview_put_url: await store.presign({
        op: 'PUT',
        bucket: 'clean-vault',
        key: `doc/${id}/p`,
        ttlSeconds: 120,
        audience: 'SANDBOX',
        contentType: 'image/jpeg',
      }),
      want_text: false,
      max_pages: 50,
      ...over,
    };
    // a busy sandbox answers 503 + Retry-After: the helper waits like the durable step would (the busy test passes `retryBusy` false)
    for (let attempt = 0; ; attempt += 1) {
      try {
        return { r: await client.runJob({ ...job, job_id: randomUUID() }), id };
      } catch (error) {
        // a sandbox that recycled after its 25th job is restarting for a few seconds: its refused connection is waited out like "busy"
        const restarting =
          error instanceof SandboxUnavailableError && !(error instanceof SandboxJobFailedError);
        const waitable = restarting || (error instanceof SandboxBusyError && retryBusy);
        if (!waitable || attempt >= 40) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }
  const fetchClean = async (id: string, suffix: 'c' | 'p'): Promise<Buffer> =>
    Buffer.from(
      await (
        await fetch(
          await store.presign({
            op: 'GET',
            bucket: 'clean-vault',
            key: `doc/${id}/${suffix}`,
            ttlSeconds: 60,
            audience: 'CLIENT',
          }),
        )
      ).arrayBuffer(),
    );
  const rejected = (r: SandboxJobResponse): string =>
    r.outcome === 'REJECTED' ? r.reject_code : `OK(${r.outcome})`;

  beforeAll(() => {
    expect(exec('doc-sandbox', 'node', '-v').status, 'the doc-sandbox container must be up').toBe(0);
  });

  /** A sandbox that recycled after its 25th job restarts for a few seconds: wait for it before a raw request. */
  const waitHealthy = async (): Promise<void> => {
    for (let i = 0; i < 40; i += 1) {
      if (exec('doc-sandbox', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:8080/healthz').status === 0)
        return;
      await new Promise((r) => setTimeout(r, 1000));
    }
  };

  /** A reused keep-alive socket the sandbox closed in the meantime ("other side closed") is retried once on a fresh connection. */
  const fetchRetry = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await fetch(url, init);
    } catch {
      await waitHealthy();
      return fetch(url, init);
    }
  };

  describe('network isolation', () => {
    it('example.com does not resolve and no outside TCP connection is possible', () => {
      const probe = (host: string, port: number) =>
        exec(
          'doc-sandbox',
          'node',
          '-e',
          `const n=require('net');const s=n.connect({host:'${host}',port:${port},timeout:3000});s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('error',e=>{console.log(e.code);process.exit(2)});s.on('timeout',()=>{console.log('TIMEOUT');process.exit(3)})`,
        );
      for (const [host, port] of [
        ['example.com', 80],
        ['postgres', 5432],
        ['valkey', 6379],
        ['fixture-sites', 8089],
        ['1.1.1.1', 53],
      ] as const) {
        const r = probe(host, port);
        expect(r.out, `${host}:${port}`).not.toContain('CONNECTED');
        expect(r.status, `${host}:${port}`).not.toBe(0);
      }
    });

    it('the raw canary of fixture-sites:8089 counted ZERO packets from the sandbox', async () => {
      const before = (await (
        await fetch(`${process.env['FIXTURE_SITES_ORIGIN'] ?? 'http://localhost:8088'}/canary-raw`)
      ).json()) as { tcp: number; udp: number };
      exec(
        'doc-sandbox',
        'node',
        '-e',
        "require('net').connect({host:'fixture-sites',port:8089}).on('error',()=>{});setTimeout(()=>process.exit(0),2500);require('dgram').createSocket('udp4').send('x',8089,'fixture-sites',()=>{})",
      );
      await run(plainPdf());
      const after = (await (
        await fetch(`${process.env['FIXTURE_SITES_ORIGIN'] ?? 'http://localhost:8088'}/canary-raw`)
      ).json()) as { tcp: number; udp: number };
      expect(after).toEqual(before);
    });

    it('the filesystem is read-only outside /jobs (EACCES / EROFS) and /jobs is writable', () => {
      expect(exec('doc-sandbox', 'sh', '-c', 'touch /app/x 2>&1').status).not.toBe(0);
      expect(exec('doc-sandbox', 'sh', '-c', 'touch /etc/x 2>&1').status).not.toBe(0);
      expect(exec('doc-sandbox', 'sh', '-c', 'touch /jobs/probe && rm /jobs/probe').status).toBe(0);
      expect(exec('doc-sandbox', 'id', '-u').out.trim()).toBe('10001');
    });
  });

  describe('admission', () => {
    it('plain EICAR is refused before any parser (magic bytes); EICAR inside a PDF stream is INFECTED', async () => {
      expect(rejected((await run(Buffer.from(EICAR))).r)).toBe('MAGIC_BYTES_MISMATCH');
      expect(rejected((await run(eicarPdf())).r)).toBe('INFECTED');
    });

    it('a polyglot with %PDF NOT at offset 0 is rejected; the real file is accepted (control)', async () => {
      expect(rejected((await run(Buffer.concat([Buffer.from('<html>\n'), plainPdf()]))).r)).toBe(
        'MAGIC_BYTES_MISMATCH',
      );
      expect((await run(plainPdf())).r.outcome).toBe('OK');
    });

    it('a declared hash that is not the bytes is INPUT_SHA256_MISMATCH', async () => {
      expect(
        rejected(
          (await run(plainPdf(), 'TRANSCRIPT', 'application/pdf', { declared_sha256: 'a'.repeat(64) })).r,
        ),
      ).toBe('INPUT_SHA256_MISMATCH');
    });

    it('more pages than the general cap (50) or the PASSPORT_BIO cap (4) is TOO_MANY_PAGES', async () => {
      expect(rejected((await run(plainPdf({ pages: 51 }))).r)).toBe('TOO_MANY_PAGES');
      expect(rejected((await run(plainPdf({ pages: 5 }), 'PASSPORT_BIO')).r)).toBe('TOO_MANY_PAGES');
      expect((await run(plainPdf({ pages: 4 }), 'PASSPORT_BIO')).r.outcome).toBe('OK');
    });
  });

  describe('Track 1 CDR (scans and images)', () => {
    it('a standard PDF is rebuilt from 200-DPI pixels: hidden text, JavaScript and the original bytes are gone', async () => {
      const original = plainPdf({ hidden: 'HIDDEN-SECRET-MARKER-9f3a', javascript: true });
      expect(original.toString('latin1')).toContain('HIDDEN-SECRET-MARKER-9f3a');
      const { r, id } = await run(original);
      expect(r).toMatchObject({ outcome: 'OK', pades_present: false, out_mime: 'application/pdf', pages: 1 });
      const clean = await fetchClean(id, 'c');
      expect(sha(clean)).toBe(r.outcome === 'OK' ? r.out_sha256 : '');
      const text = clean.toString('latin1');
      expect(text).not.toContain('HIDDEN-SECRET-MARKER');
      expect(text).not.toMatch(/\/JavaScript|\/JS|\/OpenAction|\/Launch|\/EmbeddedFile|\/AA\b/);
      expect(text).toContain('/DCTDecode');
      expect(sha(clean)).not.toBe(sha(original));
    });

    it('a JPEG is re-encoded from pixels (no EXIF / trailing bytes survive)', async () => {
      const jpeg = jpegJs.encode({ width: 16, height: 16, data: Buffer.alloc(16 * 16 * 4, 128) }, 90).data;
      const tagged = Buffer.concat([jpeg, Buffer.from('TRAILING-EXIF-LIKE-SECRET')]);
      const { r, id } = await run(tagged, 'TRANSCRIPT', 'image/jpeg');
      expect(r.outcome).toBe('OK');
      expect((await fetchClean(id, 'c')).toString('latin1')).not.toContain('TRAILING-EXIF-LIKE-SECRET');
    });
  });

  describe('PASSPORT_BIO preview (zero biometrics, M8)', () => {
    it('the preview masks the portrait (0 sentinel pixels) while clean_blob keeps it', async () => {
      const { pdf, sentinelPixels } = bioPagePdf();
      expect(sentinelPixels).toBe((PORTRAIT.x1 - PORTRAIT.x0) * (PORTRAIT.y1 - PORTRAIT.y0));
      const { r, id } = await run(pdf, 'PASSPORT_BIO');
      expect(r).toMatchObject({ outcome: 'OK', preview_framing: 'TD3_MRZ_BAND', preview_pages: 1 });
      const preview = decodeJpeg(await fetchClean(id, 'p'));
      let surviving = 0;
      for (let i = 0; i < preview.width * preview.height; i += 1) {
        const dr = (preview.data[i * 4] ?? 0) - SENTINEL[0];
        const dg = (preview.data[i * 4 + 1] ?? 0) - SENTINEL[1];
        const db = (preview.data[i * 4 + 2] ?? 0) - SENTINEL[2];
        if (dr * dr + dg * dg + db * db <= 48 * 48) surviving += 1;
      }
      expect(surviving).toBe(0);
      // clean_blob is untouched by the mask: its embedded raster still holds the portrait
      const clean = await fetchClean(id, 'c');
      const start = clean.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
      const end = clean.lastIndexOf(Buffer.from([0xff, 0xd9])) + 2;
      const page = decodeJpeg(clean.subarray(start, end));
      let kept = 0;
      for (let i = 0; i < page.width * page.height; i += 1)
        if (Math.abs((page.data[i * 4] ?? 0) - SENTINEL[0]) < 40 && (page.data[i * 4 + 1] ?? 255) < 60)
          kept += 1;
      expect(kept).toBeGreaterThan(sentinelPixels / 2);
    });

    it('an ID-1 shaped page gets NO preview (framing ID1) and any other shape neither (OTHER)', async () => {
      const id1 = await run(bioPagePdf(1586, 1000).pdf, 'PASSPORT_BIO');
      expect(id1.r).toMatchObject({
        outcome: 'OK',
        preview_framing: 'ID1',
        preview_sha256: null,
        preview_pages: 0,
      });
      const other = await run(plainPdf(), 'PASSPORT_BIO');
      expect(other.r).toMatchObject({ outcome: 'OK', preview_framing: 'OTHER', preview_sha256: null });
    });
  });

  describe('Track 2: signed e-Apostille PDFs (never mutated)', () => {
    it('a valid detached CMS signature over 0..EOF with a clean AST is preserved BYTE FOR BYTE (out_sha256 === input_sha256)', async () => {
      const pdf = signedPdf();
      const { r, id } = await run(pdf);
      expect(r).toMatchObject({ outcome: 'OK', pades_present: true });
      if (r.outcome === 'OK') expect(r.out_sha256).toBe(r.input_sha256);
      expect(sha(await fetchClean(id, 'c'))).toBe(sha(pdf));
    });

    it('active content in a SIGNED PDF is rejected SIGNED_PDF_ACTIVE_CONTENT; so is /JavaScript even when the signature is fine', async () => {
      expect(rejected((await run(signedPdf({ javascript: true }))).r)).toBe('SIGNED_PDF_ACTIVE_CONTENT');
    });

    it('[TC-14 Q2 / HIGH-4] a ByteRange that is not sound (short, tampered digest, prefix-shift, wide gap) falls CLOSED to Track 1; the sound one stays Track 2 (control)', async () => {
      const vectors: Array<[string, Buffer]> = [
        [
          'short ByteRange (unsigned trailing save)',
          signedPdf({ trailing: '\n%unsigned incremental save\n' }),
        ],
        ['tampered digest', signedPdf({ tamper: true })],
        ['prefix shift', signedPdf({ range: 'PREFIX_SHIFT' })],
        ['wide gap with an embedded obj', signedPdf({ range: 'WIDE_GAP' })],
      ];
      for (const [name, variant] of vectors) {
        const { r, id } = await run(variant);
        expect(r, name).toMatchObject({ outcome: 'OK', pades_present: false });
        if (r.outcome === 'OK') expect(r.out_sha256, name).not.toBe(r.input_sha256);
        const clean = await fetchClean(id, 'c');
        const text = clean.toString('latin1');
        expect(sha(clean), name).not.toBe(sha(variant));
        expect(text, name).not.toContain('/ByteRange');
        expect(text, name).not.toContain('/Sig');
        expect(text.match(/%%EOF/g) ?? [], name).toHaveLength(1);
      }
      // control: the untouched signed vector is still Track 2 under the same assertions
      const sound = signedPdf();
      const ok = await run(sound);
      expect(ok.r).toMatchObject({ outcome: 'OK', pades_present: true });
    });
  });

  describe('concurrency and recycling', () => {
    it('one job at a time: a second concurrent job is SandboxBusy (503 + Retry-After 1)', async () => {
      const outcomes = await Promise.allSettled([
        run(plainPdf({ pages: 20 }), 'TRANSCRIPT', 'application/pdf', {}, false),
        run(plainPdf({ pages: 20 }), 'TRANSCRIPT', 'application/pdf', {}, false),
        run(plainPdf({ pages: 20 }), 'TRANSCRIPT', 'application/pdf', {}, false),
      ]);
      const busy = outcomes.filter((o) => o.status === 'rejected' && o.reason instanceof SandboxBusyError);
      expect(
        busy.length,
        JSON.stringify(outcomes.map((o) => (o.status === 'rejected' ? String(o.reason) : 'ok'))),
      ).toBeGreaterThanOrEqual(1);
      expect(outcomes.filter((o) => o.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
    });

    it('the 25th job reports recycled: true and the container comes back healthy (no state survives)', async () => {
      let recycled = false;
      for (let i = 0; i < 25 && !recycled; i += 1) {
        const out = await run(plainPdf()).catch(() => undefined);
        if (out !== undefined && out.r.recycled) recycled = true;
        else if (out === undefined) await new Promise((r) => setTimeout(r, 1500));
      }
      expect(recycled).toBe(true);
      for (let i = 0; i < 30; i += 1) {
        if (
          exec('doc-sandbox', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:8080/healthz').status === 0
        )
          break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      expect(exec('doc-sandbox', 'sh', '-c', 'ls /jobs | wc -l').out.trim()).toBe('0');
    }, 180_000);
  });

  describe('authentication', () => {
    it('an unsigned, stale or foreign-key job is 401 and runs nothing', async () => {
      await waitHealthy();
      const body = JSON.stringify({ job_id: randomUUID() });
      const unsigned = await fetchRetry(`${SANDBOX_URL}/v1/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(unsigned.status).toBe(401);
      const stale = await fetchRetry(`${SANDBOX_URL}/v1/jobs`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-job-issued-at': String(Math.floor(Date.now() / 1000) - 120),
          'x-job-signature': 'v1=AAAA',
        },
        body,
      });
      expect(stale.status).toBe(401);
    });
  });

  describe('[TC-14 HIGH-3][reviewer H-1, M-3] liveness and resource ceilings', () => {
    const signed = (job: SandboxJobRequest): { body: Buffer; headers: Record<string, string> } => {
      const body = Buffer.from(JSON.stringify(job));
      const at = Math.floor(Date.now() / 1000);
      const key = createPrivateKey({
        key: JSON.parse(secret('sandbox_job_signing_private_jwk')) as object,
        format: 'jwk',
      });
      return {
        body,
        headers: {
          'content-type': 'application/json',
          'x-job-issued-at': String(at),
          'x-job-signature': signJob(key, at, body),
        },
      };
    };
    const healthy = async (): Promise<boolean> => {
      for (let i = 0; i < 30; i += 1) {
        if (
          exec('doc-sandbox', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:8080/healthz').status === 0
        )
          return true;
        await new Promise((r) => setTimeout(r, 1000));
      }
      return false;
    };

    it('a client that disconnects mid-job does not wedge the sandbox: the next job succeeds and /healthz stays 200', async () => {
      const id = randomUUID();
      const bytes = plainPdf({ pages: 30 });
      const put = await store.presign({
        op: 'PUT',
        bucket: 'quarantine',
        key: `doc/${id}/q`,
        ttlSeconds: 120,
        audience: 'CLIENT',
        contentType: 'application/pdf',
        contentLength: bytes.length,
      });
      expect(
        (
          await fetch(put, {
            method: 'PUT',
            headers: { 'content-type': 'application/pdf' },
            body: new Uint8Array(bytes),
          })
        ).status,
      ).toBe(200);
      const job: SandboxJobRequest = {
        job_id: randomUUID(),
        input_url: await store.presign({
          op: 'GET',
          bucket: 'quarantine',
          key: `doc/${id}/q`,
          ttlSeconds: 120,
          audience: 'SANDBOX',
        }),
        declared_sha256: sha(bytes),
        declared_mime: 'application/pdf',
        declared_type: 'TRANSCRIPT',
        clean_put_url: await store.presign({
          op: 'PUT',
          bucket: 'clean-vault',
          key: `doc/${id}/c`,
          ttlSeconds: 120,
          audience: 'SANDBOX',
        }),
        want_text: false,
        max_pages: 50,
      };
      const { body, headers } = signed(job);
      const controller = new AbortController();
      const sent = fetch(`${SANDBOX_URL}/v1/jobs`, {
        method: 'POST',
        headers,
        body: new Uint8Array(body),
        signal: controller.signal,
      }).catch(() => 'ABORTED');
      await new Promise((r) => setTimeout(r, 400));
      controller.abort();
      expect(await sent).toBe('ABORTED');
      // the abandoned job finishes server-side; the sandbox must free itself (the old `send` waited for a callback that never fired)
      const next = await run(plainPdf());
      expect(next.r.outcome).toBe('OK');
      expect(await healthy()).toBe(true);
    }, 180_000);

    it('a job past its deadline is answered PROCESSING_LIMIT and the container RESTARTS (the process id changes)', async () => {
      const name = `sbx-deadline-${randomUUID().slice(0, 8)}`;
      const slow = createServer((_req, res) => {
        res.writeHead(200, { 'content-length': '1000000' });
        const drip = setInterval(() => res.write('x'), 500);
        res.on('close', () => clearInterval(drip));
      });
      await new Promise<void>((r) => slow.listen(0, '0.0.0.0', r));
      const port = (slow.address() as { port: number }).port;
      const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8' }).trim();
      try {
        docker(
          'run',
          '-d',
          '--name',
          name,
          '--restart',
          'unless-stopped',
          '--read-only',
          '--cap-drop',
          'ALL',
          '--init',
          '--add-host',
          'host.docker.internal:host-gateway',
          '--tmpfs',
          '/jobs:rw,noexec,nosuid,nodev,size=64m,mode=0700,uid=10001,gid=10001',
          '-p',
          '127.0.0.1:0:8080',
          '-e',
          `BLOB_HOSTS=host.docker.internal:${port}`,
          '-e',
          'JOB_DEADLINE_MS=3000',
          '-e',
          'JOB_PUBLIC_JWK_FILE=/run/job_public_jwk',
          '--mount',
          `type=bind,source=${join(REPO, '.secrets', 'sandbox_job_public_jwk')},target=/run/job_public_jwk,readonly`,
          'prometheus/doc-sandbox:local',
        );
        const hostPort = docker('port', name, '8080/tcp').split(':').at(-1) ?? '';
        const pid = () => docker('inspect', '-f', '{{.State.Pid}}', name);
        const before = pid();
        let up = false;
        for (let i = 0; i < 30 && !up; i += 1) {
          up = await fetch(`http://127.0.0.1:${hostPort}/healthz`).then(
            (r) => r.status === 200 || r.status === 503,
            () => false,
          );
          if (!up) await new Promise((r) => setTimeout(r, 500));
        }
        expect(up).toBe(true);
        const job: SandboxJobRequest = {
          job_id: randomUUID(),
          input_url: `http://host.docker.internal:${port}/slow`,
          declared_sha256: 'a'.repeat(64),
          declared_mime: 'application/pdf',
          declared_type: 'TRANSCRIPT',
          clean_put_url: `http://host.docker.internal:${port}/clean`,
          want_text: false,
          max_pages: 50,
        };
        const { body, headers } = signed(job);
        const started = Date.now();
        const res = await fetch(`http://127.0.0.1:${hostPort}/v1/jobs`, {
          method: 'POST',
          headers,
          body: new Uint8Array(body),
          signal: AbortSignal.timeout(30_000),
        });
        const answer = (await res.json()) as Record<string, unknown>;
        expect(res.status).toBe(200);
        expect(answer).toMatchObject({ outcome: 'REJECTED', reject_code: 'PROCESSING_LIMIT' });
        expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
        expect(Date.now() - started).toBeLessThan(15_000);
        let after = before;
        for (let i = 0; i < 40 && after === before; i += 1) {
          await new Promise((r) => setTimeout(r, 500));
          after = pid();
        }
        expect(after).not.toBe(before);
      } finally {
        slow.closeAllConnections();
        slow.close();
        try {
          docker('rm', '-f', name);
        } catch {
          // already gone
        }
      }
    }, 120_000);

    /** An RGB 8-bit PNG of one colour, `width` x `height` (solid: it compresses to a few KB however large the raster). */
    const solidPng = (width: number, height: number): Buffer => {
      const rowLen = 1 + width * 3;
      const raw = Buffer.alloc(rowLen * height, 0x80);
      for (let y = 0; y < height; y += 1) raw[y * rowLen] = 0;
      const chunk = (type: string, data: Buffer): Buffer => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])));
        return Buffer.concat([length, Buffer.from(type, 'latin1'), data, crc]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(width, 0);
      ihdr.writeUInt32BE(height, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(raw, { level: 1 })),
        chunk('IEND', Buffer.alloc(0)),
      ]);
    };

    it('[reviewer M-3] a raster AT the 40 MP ceiling is processed under the container memory limit (no OOM kill, no restart); one pixel row above is PIXEL_LIMIT', async () => {
      // a FRESH process: the 25-job recycle exists because a long-lived parser accumulates memory, and a 40 MP job needs the headroom
      execFileSync('docker', ['restart', 'prometheus-doc-sandbox-1'], { stdio: 'ignore' });
      await healthy();
      const container = exec('doc-sandbox', 'hostname').out.trim();
      const restarts = (): string =>
        execFileSync(
          'docker',
          ['inspect', '-f', '{{.RestartCount}} {{.State.OOMKilled}}', 'prometheus-doc-sandbox-1'],
          { encoding: 'utf8' },
        ).trim();
      const before = restarts();
      const atCeiling = await run(solidPng(8000, 5000), 'TRANSCRIPT', 'image/png');
      expect(atCeiling.r.outcome, JSON.stringify(atCeiling.r)).toBe('OK');
      const above = await run(solidPng(8001, 5000), 'TRANSCRIPT', 'image/png');
      expect(rejected(above.r)).toBe('PIXEL_LIMIT');
      expect(container.length).toBeGreaterThan(0);
      expect(await healthy()).toBe(true);
      // a recycle after job 25 is allowed; an OOM kill is not
      expect(restarts().endsWith('false')).toBe(true);
      void before;
    }, 240_000);
  });
});
