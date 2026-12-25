import type { VaultConfig } from '@prometheus/config';
import type {
  SecretsPort,
  VaultBlobs,
  VaultBlobStorePort,
  VaultObjectStreamPort,
} from '@prometheus/infra-ports';
import { S3BlobEraserAdapter, S3VaultBlobStore } from '@prometheus/infra-adapters/s3-vault';

/** The vault's object store as the core holds it: the presigning and streaming store, and one eraser per bucket. */
export interface VaultAdapters {
  readonly store: VaultBlobStorePort & VaultObjectStreamPort;
  readonly erasers: VaultBlobs;
  destroy(): void;
}

/** The one place of the core that knows which object store a deployment has (ADR-S-T8-02). The Azure SDK is loaded only by a process that has a blob account. */
export async function openVaultAdapters(vault: VaultConfig, secrets: SecretsPort): Promise<VaultAdapters> {
  switch (vault.kind) {
    case 's3': {
      const s3 = {
        region: vault.region,
        accessKeyId: vault.accessKeyId,
        secretAccessKey: await secrets.getSecret('s3_secret_access_key'),
        ...(vault.caPath === undefined ? {} : { caPath: vault.caPath }),
      };
      const eraser = (bucket: string) =>
        new S3BlobEraserAdapter({ ...s3, endpoint: vault.internalEndpoint, bucket });
      const erasers = {
        quarantine: eraser(vault.quarantineBucket),
        cleanVault: eraser(vault.cleanVaultBucket),
        exports: eraser(vault.exportsBucket),
      };
      const store = new S3VaultBlobStore({
        ...s3,
        publicEndpoint: vault.endpoint,
        internalEndpoint: vault.internalEndpoint,
        sandboxEndpoint: vault.sandboxEndpoint,
        quarantineBucket: vault.quarantineBucket,
        cleanVaultBucket: vault.cleanVaultBucket,
        exportsBucket: vault.exportsBucket,
      });
      return {
        store,
        erasers,
        destroy() {
          for (const e of Object.values(erasers)) e.destroy();
          store.destroy();
        },
      };
    }
    case 'azure-blob': {
      const { AzureBlobEraserAdapter, AzureVaultBlobStore, openBlobService } =
        await import('@prometheus/infra-adapters/azure');
      const service = openBlobService(vault.accountUrl, vault.identityClientId);
      const eraser = (bucket: string) => new AzureBlobEraserAdapter(service.getContainerClient(bucket));
      return {
        store: new AzureVaultBlobStore({
          service,
          publicEndpoint: vault.publicEndpoint,
          accountEndpoint: vault.accountUrl,
          quarantineBucket: vault.quarantineBucket,
          cleanVaultBucket: vault.cleanVaultBucket,
          exportsBucket: vault.exportsBucket,
        }),
        erasers: {
          quarantine: eraser(vault.quarantineBucket),
          cleanVault: eraser(vault.cleanVaultBucket),
          exports: eraser(vault.exportsBucket),
        },
        destroy() {
          // the SDK client holds no handle of its own
        },
      };
    }
  }
}
