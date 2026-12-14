import { failureView } from '@prometheus/api-client';
import type { FailureLike } from '@prometheus/ui-tokens/problem';
import type { DocumentMime, DocumentView, UploadUrlResponse } from './api';

/**
 * One upload of one picked file into one checklist slot, exactly the vault protocol (apps/core `DocumentService`, ENG-T5 5.2):
 *   1. `POST /documents/upload-url` {slot_group_id, size_bytes, mime} -> a `<= 5 min` presigned PUT into quarantine (type + size signed);
 *   2. the SHA-256 of the bytes (the confirm body; the sandbox recomputes it from the quarantined object);
 *   3. the PUT of the bytes to that URL with the headers the server named (XHR for progress; no credentials; abortable);
 *   4. `POST /documents/:id/confirm` {sha256} with one Idempotency-Key for the run -> WF-04 (sandbox, validators) starts;
 *   5. `GET /documents/:id` until the verdict (VALIDATED / REJECTED / NEEDS_HUMAN_GLANCE) or the wait ends ("still checking").
 * The URL is a bearer secret: held in this closure for one PUT, never stored, logged or sent anywhere else. Nothing of the file is read
 * except what the hash and the PUT need. Every dependency is injected, so the whole protocol is unit-tested without a network.
 */

export type UploadStep = 'url' | 'put' | 'confirm' | 'status';

export type UploadState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'preparing' }
  | { readonly kind: 'uploading'; readonly percent: number }
  | { readonly kind: 'confirming' }
  | { readonly kind: 'validating'; readonly documentId: string; readonly long: boolean }
  | { readonly kind: 'verdict'; readonly document: DocumentView }
  | { readonly kind: 'failed'; readonly step: UploadStep; readonly failure: FailureLike };

export interface UploadDeps {
  readonly requestUploadUrl: (
    body: { readonly slot_group_id: string; readonly size_bytes: number; readonly mime: DocumentMime },
    signal: AbortSignal,
  ) => Promise<UploadUrlResponse>;
  readonly hash: (file: Blob) => Promise<string>;
  readonly put: (
    target: UploadUrlResponse,
    file: Blob,
    onProgress: (percent: number) => void,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly confirm: (documentId: string, sha256: string, idempotencyKey: string) => Promise<unknown>;
  readonly read: (documentId: string, signal: AbortSignal) => Promise<DocumentView>;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly newKey: () => string;
}

/** The read rhythm while the sandbox works: quick at first; past ~2.5 minutes (the sandbox deadline + slack) the row says "still checking". */
const READS_MS: readonly number[] = [1500, 2000, 2000, 3000, 3000, 5000, 5000, 8000, 8000, 10_000];
const LONG_AFTER_MS = 150_000;
const OPEN: ReadonlySet<string> = new Set(['PENDING', 'VALIDATING']);

/** A PUT the store refused or that never arrived (the presign expired, a network drop): a transport-like failure, retryable. */
export class UploadPutError extends Error {
  override readonly name = 'UploadPutError';
  constructor(readonly status: number) {
    super(`upload PUT answered ${String(status)}`);
  }
}

const asFailure = (error: unknown): FailureLike =>
  error instanceof UploadPutError ? { kind: 'network' } : failureView(error);

export async function runUpload(
  input: { readonly file: Blob; readonly mime: DocumentMime; readonly slotGroupId: string },
  deps: UploadDeps,
  emit: (state: UploadState) => void,
  signal: AbortSignal,
): Promise<UploadState> {
  const done = (state: UploadState): UploadState => {
    if (!signal.aborted) emit(state);
    return state;
  };
  let step: UploadStep = 'url';
  try {
    emit({ kind: 'preparing' });
    const target = await deps.requestUploadUrl(
      { slot_group_id: input.slotGroupId, size_bytes: input.file.size, mime: input.mime },
      signal,
    );
    const sha256 = await deps.hash(input.file);
    step = 'put';
    emit({ kind: 'uploading', percent: 0 });
    await deps.put(target, input.file, (percent) => emit({ kind: 'uploading', percent }), signal);
    if (signal.aborted) return { kind: 'idle' };
    // from here on the server owns the document: the run is no longer cancellable
    step = 'confirm';
    emit({ kind: 'confirming' });
    await deps.confirm(target.document_id, sha256, deps.newKey());
    step = 'status';
    const started = Date.now();
    for (let read = 0; ; read += 1) {
      const long = Date.now() - started > LONG_AFTER_MS;
      emit({ kind: 'validating', documentId: target.document_id, long });
      await deps.sleep(READS_MS[read] ?? 15_000, signal);
      const document = await deps.read(target.document_id, signal);
      if (!OPEN.has(document.validation_status)) return done({ kind: 'verdict', document });
    }
  } catch (error) {
    if (signal.aborted) return { kind: 'idle' };
    return done({ kind: 'failed', step, failure: asFailure(error) });
  }
}

/**
 * The browser PUT: XMLHttpRequest for upload progress, to the presigned URL only when it is an absolute http(s) URL, with exactly the
 * headers the server named, no credentials, abortable. A 2xx is success; anything else is an `UploadPutError`.
 */
export function xhrPut(
  target: UploadUrlResponse,
  file: Blob,
  onProgress: (percent: number) => void,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(target.upload_url);
    } catch {
      reject(new UploadPutError(0));
      return;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      reject(new UploadPutError(0));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open(target.method, url.href);
    xhr.withCredentials = false;
    for (const [name, value] of Object.entries(target.headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(100);
        resolve();
      } else reject(new UploadPutError(xhr.status));
    };
    xhr.onerror = () => reject(new UploadPutError(0));
    xhr.onabort = () => reject(new UploadPutError(0));
    signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });
}
