import type { BlobServiceClient } from '@azure/storage-blob';
import { assertReadLink, type ReadLinkRequest, type VaultBlobReaderPort } from '@prometheus/infra-ports';
import { blobUrl, UserDelegationSigner } from './user-delegation-sas.js';

export interface AzureVaultReaderOptions {
  /** Authenticated as the ops-api identity, which may read the clean container and nothing else. */
  readonly service: BlobServiceClient;
  /** The host the person who downloads resolves (`https://blob.<domain>`). */
  readonly publicEndpoint: string;
  readonly cleanVaultBucket: string;
  readonly now?: () => number;
}

/** Azure Blob {@link VaultBlobReaderPort}: one method on purpose, so nothing that holds it can list, write or delete. */
export class AzureVaultBlobReader implements VaultBlobReaderPort {
  private readonly signer: UserDelegationSigner;

  constructor(private readonly options: AzureVaultReaderOptions) {
    this.signer = new UserDelegationSigner(options.service, options.now);
  }

  async readLink(request: ReadLinkRequest): Promise<string> {
    assertReadLink(request);
    const { publicEndpoint, cleanVaultBucket } = this.options;
    const sas = await this.signer.sign({
      container: cleanVaultBucket,
      blob: request.key,
      op: 'GET',
      ttlSeconds: request.ttlSeconds,
      response: { disposition: `attachment; filename="${request.filename}"`, contentType: request.mime },
    });
    return blobUrl(publicEndpoint, cleanVaultBucket, request.key, sas);
  }
}
