/**
 * Deletion-only view of one bucket/container, for the vault's transactional blob-erasure outbox (ENG-T5 H5). Separate from
 * `BlobStorePort` on purpose: the Wiki snapshot store stays append-only by type, and only the vault can erase.
 * Keys are bucket-relative (`doc/<document_id>/...`, no applicant id, no filename).
 */
export type EraseOutcome = 'DELETED' | 'ABSENT';

export interface BlobEraserPort {
  readonly bucket: string;
  /** Deletes the object under `key`; a missing object is success (`ABSENT`): erasure is idempotent. */
  deleteObject(key: string): Promise<EraseOutcome>;
  /**
   * EVERY key under `prefix` (bucket-relative), in lexical order. The result is complete across vendor pages (S3 lists 1000 keys
   * per page, Azure 5000): a multi-page preview erased by prefix must never leave a page behind.
   */
  listKeys(prefix: string): Promise<string[]>;
}

/** The two buckets of the vault (ADR-003): untrusted uploads, and the sanitised documents. */
export interface VaultBlobs {
  readonly quarantine: BlobEraserPort;
  readonly cleanVault: BlobEraserPort;
}
