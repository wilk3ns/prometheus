/**
 * The vault's object store as the document pipeline sees it (ENG-T5 M-C, TECH_CONSULT-10 INFO): presigned access to the three
 * buckets (`exports` is read-only to a browser: a Stage 8 handover archive), and a HEAD. Sibling of `BlobEraserPort` (which stays erase-only) and of the append-only Wiki `BlobStorePort`.
 * Keys are bucket-relative (`doc/<document_id>/...`), never an applicant id or a filename.
 */
export type VaultBucket = 'quarantine' | 'clean-vault' | 'exports';

interface PresignRequest {
  readonly bucket: VaultBucket;
  readonly key: string;
  /** At most 300 (5 minutes); an adapter refuses more. */
  readonly ttlSeconds: number;
  /**
   * Who will use the URL. The host is part of a presigned signature: a browser reaches the store at its public endpoint, the
   * air-gapped sandbox at the internal one.
   */
  readonly audience: 'CLIENT' | 'SANDBOX';
}

export interface PresignGetRequest extends PresignRequest {
  /** ASCII `Content-Disposition` filename (the portals refuse anything else). */
  readonly downloadName?: string;
  /** The `Content-Type` the response is served with (a handover archive is `application/zip`). */
  readonly responseContentType?: string;
}

export interface PresignPutRequest extends PresignRequest {
  /** Both are signed when given, so the upload cannot change type or size. */
  readonly contentType?: string;
  readonly contentLength?: number;
}

/** Every header name a {@link PutLink} may carry. A store that needs another one is a change of ADR-S-T8-17 and of this list, nowhere else. */
export const PUT_LINK_HEADER_NAMES = ['content-type', 'x-ms-blob-type'] as const;
export type PutLinkHeaders = Readonly<Partial<Record<(typeof PUT_LINK_HEADER_NAMES)[number], string>>>;

/** A signed upload link and the headers its store requires from whoever performs the PUT (ADR-S-T8-17). `content-length` is never among them: the sender derives it from the body. */
export interface PutLink {
  readonly url: string;
  readonly headers: PutLinkHeaders;
}

export interface VaultBlobStorePort {
  presignGet(request: PresignGetRequest): Promise<string>;
  presignPut(request: PresignPutRequest): Promise<PutLink>;
  /** Size of the stored object, or `undefined` when there is none. */
  head(bucket: VaultBucket, key: string): Promise<{ readonly sizeBytes: number } | undefined>;
}

export const MAX_PRESIGN_TTL_SECONDS = 300;

/**
 * Streaming access for the Stage 8 handover archive (F-16): the archive is assembled from `clean-vault` objects and written into
 * `exports` WITHOUT ever holding an object in memory. Sibling of {@link VaultBlobStorePort}; an adapter implements both.
 */
export interface VaultObjectStreamPort {
  /** The bytes of a `clean-vault` object, in order, with the vendor's own backpressure. Throws when the object is absent. */
  readCleanVault(key: string): Promise<AsyncIterable<Uint8Array>>;
  /**
   * Writes one `exports` object of exactly `contentLength` bytes (the archive size is known before the first byte: STORE mode). A body
   * that ends short or runs long fails the write and leaves no object.
   */
  putExport(key: string, body: AsyncIterable<Uint8Array>, contentLength: number): Promise<void>;
}
