/**
 * The back office's READ-ONLY face of the vault (ENG-T8 P8b, plan "VaultBlobReaderPort"): one short-lived download link for one sanitised `clean-vault` object, for an operator who holds a live
 * break-glass grant. It is all the ops-api holds of the object store: no list, no put, no delete, no head, no stream (the full {@link VaultBlobStorePort} stays with the core). The adapter signs with a
 * credential that can only GET on `clean-vault`, so the port and the store policy say the same thing twice.
 */
export const MIN_READ_LINK_TTL_SECONDS = 5;
export const MAX_READ_LINK_TTL_SECONDS = 60;

/** A content type a browser would execute as a page: the link is refused whatever its disposition says. */
export class BlobMimeForbiddenError extends Error {
  override readonly name = 'BlobMimeForbiddenError';
  readonly code = 'BLOB_MIME_FORBIDDEN';
  constructor() {
    super('BLOB_MIME_FORBIDDEN');
  }
}

const ACTIVE_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
]);

/** HTML and SVG, whatever their case or parameters. Every adapter of the port calls this before it signs. */
export function assertReadableMime(mime: string): void {
  const essence = (mime.split(';', 1)[0] ?? '').trim().toLowerCase();
  if (ACTIVE_CONTENT_TYPES.has(essence)) throw new BlobMimeForbiddenError();
}

export interface ReadLinkRequest {
  /** Bucket-relative key of a `clean-vault` object. */
  readonly key: string;
  /** 5 to 60 seconds; an adapter refuses anything else. */
  readonly ttlSeconds: number;
  /** The name the download is saved under: ASCII letters, digits, `.`, `_` and `-` only. */
  readonly filename: string;
  /** The stored media type; the response is served with exactly this type. */
  readonly mime: string;
}

const SAFE_FILENAME = /^[A-Za-z0-9._-]{1,128}$/;

/** Everything a read link must satisfy before it is signed: the lifetime, a filename that cannot break out of its header, no active content. Every adapter calls it first. */
export function assertReadLink({ ttlSeconds, filename, mime }: ReadLinkRequest): void {
  if (
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < MIN_READ_LINK_TTL_SECONDS ||
    ttlSeconds > MAX_READ_LINK_TTL_SECONDS
  )
    throw new RangeError(
      `read link ttl must be ${MIN_READ_LINK_TTL_SECONDS}..${MAX_READ_LINK_TTL_SECONDS} whole seconds`,
    );
  if (!SAFE_FILENAME.test(filename)) throw new RangeError('read link filename has a forbidden character');
  assertReadableMime(mime);
}

export interface VaultBlobReaderPort {
  readLink(request: ReadLinkRequest): Promise<string>;
}
