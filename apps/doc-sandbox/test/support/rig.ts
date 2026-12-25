import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { SandboxBusyError, SandboxJobFailedError, SandboxUnavailableError } from '@prometheus/infra-ports';
import { HttpSandboxClient } from '@prometheus/infra-adapters/sandbox';
import { S3VaultBlobStore } from '@prometheus/infra-adapters/local';
import { type SandboxJobRequest, type SandboxJobResponse, SandboxPutHeaders } from '@prometheus/contracts';

/** The real stack a sandbox IT talks to (`doc-sandbox` through `sbx-gateway`, MinIO): shared by `sandbox-isolation.it` and `prescreen.it`. */
export const REPO = join(import.meta.dirname, '..', '..', '..', '..');
export const SANDBOX_URL = process.env['SANDBOX_URL'] ?? 'http://localhost:8099';
export const secret = (name: string): string => readFileSync(join(REPO, '.secrets', name), 'utf8').trim();
export const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

export function createRig() {
  const store = new S3VaultBlobStore({
    endpoint: process.env['S3_ENDPOINT'] ?? 'http://localhost:9000',
    sandboxEndpoint: process.env['S3_SANDBOX_ENDPOINT'] ?? 'http://minio:9000',
    region: 'eu-central-1',
    accessKeyId: process.env['S3_ACCESS_KEY_ID'] ?? 'minio-dev',
    secretAccessKey: secret('s3_secret_access_key'),
    quarantineBucket: 'quarantine',
    cleanVaultBucket: 'clean-vault',
    exportsBucket: 'exports',
  });
  const client = new HttpSandboxClient({
    baseUrl: SANDBOX_URL,
    privateJwk: secret('sandbox_job_signing_private_jwk'),
  });

  /** Uploads `bytes` as the quarantined object of a new document id, runs the job, returns the verdict and the keys. */
  async function run(
    bytes: Buffer,
    type = 'TRANSCRIPT',
    mime: SandboxJobRequest['declared_mime'] = 'application/pdf',
    over: Partial<SandboxJobRequest> = {},
    retryBusy = true,
  ): Promise<{ r: SandboxJobResponse; id: string }> {
    const id = randomUUID();
    const put = await store.presignPut({
      bucket: 'quarantine',
      key: `doc/${id}/q`,
      ttlSeconds: 120,
      audience: 'CLIENT',
      contentType: mime,
      contentLength: bytes.length,
    });
    const res = await fetch(put.url, {
      method: 'PUT',
      headers: put.headers,
      body: new Uint8Array(bytes),
    });
    expect(res.status).toBe(200);
    const output = { bucket: 'clean-vault', ttlSeconds: 120, audience: 'SANDBOX' } as const;
    const clean = await store.presignPut({ ...output, key: `doc/${id}/c` });
    const preview = await store.presignPut({ ...output, key: `doc/${id}/p`, contentType: 'image/jpeg' });
    const job: SandboxJobRequest = {
      job_id: randomUUID(),
      input_url: await store.presignGet({
        bucket: 'quarantine',
        key: `doc/${id}/q`,
        ttlSeconds: 120,
        audience: 'SANDBOX',
      }),
      declared_sha256: sha(bytes),
      declared_mime: mime,
      declared_type: type,
      clean_put_url: clean.url,
      clean_put_headers: SandboxPutHeaders.parse(clean.headers),
      preview_put_url: preview.url,
      preview_put_headers: SandboxPutHeaders.parse(preview.headers),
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
          await store.presignGet({
            bucket: 'clean-vault',
            key: `doc/${id}/${suffix}`,
            ttlSeconds: 60,
            audience: 'CLIENT',
          }),
        )
      ).arrayBuffer(),
    );
  return { store, client, run, fetchClean };
}
