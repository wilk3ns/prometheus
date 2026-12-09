/**
 * The vault's object store as the document pipeline sees it (ENG-T5 M-C, TECH_CONSULT-10 INFO): presigned access to the three
 * buckets (`exports` is read-only to a browser: a Stage 8 handover archive), and a HEAD. Sibling of `BlobEraserPort` (which stays erase-only) and of the append-only Wiki `BlobStorePort`.
 * Keys are bucket-relative (`doc/<document_id>/...`), never an applicant id or a filename.
 */
export type VaultBucket = 'quarantine' | 'clean-vault' | 'exports';

export interface PresignRequest {
  readonly op: 'GET' | 'PUT';
  readonly bucket: VaultBucket;
  readonly key: string;
  /** At most 300 (5 minutes); an adapter refuses more. */
  readonly ttlSeconds: number;
  /**
   * Who will use the URL. The host is part of a presigned signature: a browser reaches the store at its public endpoint, the
   * air-gapped sandbox at the internal one.
   */
  readonly audience: 'CLIENT' | 'SANDBOX';
  /** PUT: signed, so the upload cannot change type or size. */
  readonly contentType?: string;
  readonly contentLength?: number;
  /** GET: ASCII `Content-Disposition` filename (the portals refuse anything else). */
  readonly downloadName?: string;
  /** GET: the `Content-Type` the response is served with (a handover archive is `application/zip`). */
  readonly responseContentType?: string;
}

export interface VaultBlobStorePort {
  presign(request: PresignRequest): Promise<string>;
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
