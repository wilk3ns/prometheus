import type { Kind } from './magic.js';

/** The only headers a job may ask the sandbox to send with an upload, each with its only values (ADR-S-T8-17 decision 4). The same list as `SandboxPutHeaders` of the contracts. */
export interface PutHeaders {
  readonly 'content-type'?: Kind;
  readonly 'x-ms-blob-type'?: 'BlockBlob';
}

/** A signed upload target and the headers its store requires. */
export interface UploadLink {
  readonly url: string;
  readonly headers: PutHeaders;
}

const VALUES: ReadonlyMap<string, readonly string[]> = new Map([
  ['content-type', ['application/pdf', 'image/jpeg', 'image/png']],
  ['x-ms-blob-type', ['BlockBlob']],
]);

/** Equality against the literals above and nothing else, so no other name, spelling or byte (CR and LF included) can reach a request. `undefined`: refuse the whole job. */
export function parsePutHeaders(raw: unknown): PutHeaders | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const entries: Array<[string, unknown]> = Object.entries(raw);
  const allowed = entries.every(([name, value]) => VALUES.get(name)?.some((literal) => literal === value));
  return allowed ? Object.fromEntries(entries) : undefined;
}
