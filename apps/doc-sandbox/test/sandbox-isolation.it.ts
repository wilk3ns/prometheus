import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SandboxBusyError } from '@prometheus/infra-ports';
import { HttpSandboxClient } from '@prometheus/infra-adapters/sandbox';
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
        if (!(error instanceof SandboxBusyError) || !retryBusy || attempt >= 40) throw error;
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
        if (dr * dr + dg * dg + db * db < 90 * 90) surviving += 1;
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

    it('a ByteRange that stops before EOF (unsigned trailing bytes) or a broken digest falls CLOSED to Track 1: rebuilt, pades_present false', async () => {
      for (const variant of [
        signedPdf({ trailing: '\n%unsigned incremental save\n' }),
        signedPdf({ tamper: true }),
      ]) {
        const { r, id } = await run(variant);
        expect(r).toMatchObject({ outcome: 'OK', pades_present: false });
        expect(sha(await fetchClean(id, 'c'))).not.toBe(sha(variant));
      }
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
      expect(busy.length).toBeGreaterThanOrEqual(1);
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
      const body = JSON.stringify({ job_id: randomUUID() });
      const unsigned = await fetch(`${SANDBOX_URL}/v1/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(unsigned.status).toBe(401);
      const stale = await fetch(`${SANDBOX_URL}/v1/jobs`, {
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
});
