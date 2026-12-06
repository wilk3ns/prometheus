/**
 * The vault's object store as the document pipeline sees it (ENG-T5 M-C, TECH_CONSULT-10 INFO): presigned access to the two
 * buckets, and a HEAD. Sibling of `BlobEraserPort` (which stays erase-only) and of the append-only Wiki `BlobStorePort`.
 * Keys are bucket-relative (`doc/<document_id>/...`), never an applicant id or a filename.
 */
export type VaultBucket = 'quarantine' | 'clean-vault';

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
}

export interface VaultBlobStorePort {
  presign(request: PresignRequest): Promise<string>;
  /** Size of the stored object, or `undefined` when there is none. */
  head(bucket: VaultBucket, key: string): Promise<{ readonly sizeBytes: number } | undefined>;
}

export const MAX_PRESIGN_TTL_SECONDS = 300;
