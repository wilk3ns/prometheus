import type { VaultBlobStorePort } from '@prometheus/infra-ports';

/** A short-lived read link for a sanitised `clean-vault` object, for the break-glass document view (the store itself caps a link at 300 s). */
export class VaultDocumentLinks {
  constructor(private readonly store: VaultBlobStorePort) {}

  readLink(cleanKey: string, ttlSeconds: number): Promise<string> {
    return this.store.presign({
      op: 'GET',
      bucket: 'clean-vault',
      key: cleanKey,
      ttlSeconds,
      audience: 'CLIENT',
    });
  }
}
