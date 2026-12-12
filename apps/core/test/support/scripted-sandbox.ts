import { createHash, randomUUID } from 'node:crypto';
import {
  SandboxBusyError,
  SandboxJobFailedError,
  type SandboxClientPort,
  type VaultBlobStorePort,
} from '@prometheus/infra-ports';
import type { PreviewScreen, SandboxJobRequest, SandboxJobResponse } from '@prometheus/contracts';

/** Shared by the WF-04 durability ITs: a sandbox that obeys a script per document id and records how many jobs ran at once. */
export const sha = (b: Uint8Array | string): string => createHash('sha256').update(b).digest('hex');
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const PREVIEW_BYTES = Buffer.from(`preview-raster-${randomUUID()}`);
export const PREVIEW_WUT = Buffer.from(`preview-raster-wut-${randomUUID()}`);

export interface Script {
  readonly delayMs?: number;
  /** Throw `SandboxJobFailedError` on every call for this document. */
  readonly failJob?: boolean;
  /** Which preview raster the sandbox writes: a cassette-keyed one, or (default) a unique one per document (a shared hash is a CDR collision). */
  readonly preview?: 'DEFAULT' | 'WUT';
  /** Answer "busy" on every call (the retry budget is spent against it). */
  readonly busy?: boolean;
  readonly text?: string | null;
  /** The raster the sandbox writes as the preview (the cassette is keyed on its hash). */
  readonly rasterBytes?: Buffer;
  /** The input hash the sandbox MEASURES (default: the declared one); a different one is a lying declaration. */
  readonly measured?: string;
  /** The pre-screen verdict of a GENERAL preview: anything but CLEAR makes the fake write NO preview (the real sandbox's rule). */
  readonly screen?: Exclude<PreviewScreen, 'NOT_APPLICABLE' | 'CLEAR'>;
}

/** A sandbox that obeys a script per document id and records how many jobs ran at once. */
export class ScriptedSandbox implements SandboxClientPort {
  store: VaultBlobStorePort | undefined;
  inFlight = 0;
  maxInFlight = 0;
  readonly jobs: string[] = [];
  readonly requests = new Map<string, SandboxJobRequest>();
  readonly scripts = new Map<string, Script>();
  defaultDelayMs = 0;

  async runJob(req: SandboxJobRequest): Promise<SandboxJobResponse> {
    const id = /\/doc\/([0-9a-f-]{36})\/q/.exec(req.input_url)?.[1] ?? randomUUID();
    this.jobs.push(id);
    this.requests.set(id, req);
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      const script = this.scripts.get(id) ?? {};
      await sleep(script.delayMs ?? this.defaultDelayMs);
      if (script.busy === true) throw new SandboxBusyError(1);
      if (script.failJob === true)
        throw new SandboxJobFailedError('scripted: the sandbox died on this document');
      const passport = req.declared_type === 'PASSPORT_BIO';
      const raster =
        script.rasterBytes !== undefined
          ? script.rasterBytes
          : script.preview === 'DEFAULT'
            ? PREVIEW_BYTES
            : script.preview === 'WUT'
              ? PREVIEW_WUT
              : Buffer.from(`preview-${id}`);
      let previewSha: string | null = null;
      const screened = !passport && script.screen !== undefined;
      if (req.preview_put_url !== undefined && this.store !== undefined && !screened) {
        const put = await this.store.presign({
          op: 'PUT',
          bucket: 'clean-vault',
          key: `doc/${id}/p`,
          ttlSeconds: 60,
          audience: 'CLIENT',
          contentType: 'image/jpeg',
        });
        const res = await fetch(put, {
          method: 'PUT',
          headers: { 'content-type': 'image/jpeg' },
          body: new Uint8Array(raster),
        });
        if (!res.ok) throw new Error(`preview PUT answered ${res.status}`);
        previewSha = sha(raster);
      }
      return {
        job_id: req.job_id,
        outcome: 'OK',
        input_sha256: script.measured ?? req.declared_sha256,
        out_sha256: sha(`clean:${id}`),
        out_size_bytes: 900,
        out_mime: req.declared_mime,
        preview_sha256: previewSha,
        preview_framing: passport ? 'TD3_MRZ_BAND' : 'NOT_APPLICABLE',
        preview_screen: screened
          ? (script.screen ?? 'NOT_APPLICABLE')
          : passport || previewSha === null
            ? 'NOT_APPLICABLE'
            : 'CLEAR',
        pades_present: false,
        pages: 1,
        preview_pages: previewSha === null ? 0 : 1,
        extracted_text: req.want_text ? (script.text === undefined ? 'a plain letter' : script.text) : null,
        recycled: false,
      };
    } finally {
      this.inFlight -= 1;
    }
  }
}
