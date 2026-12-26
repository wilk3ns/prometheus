import type { ErasuresExportConfig } from '@prometheus/config';
import type { ErasuresExportStorePort, SecretsPort } from '@prometheus/infra-ports';
import { FsErasuresExportStore } from '@prometheus/infra-adapters/fs-erasures';
import type { ErasuresExportAccess } from '../modules/compliance/index.js';

/** The container of the exports on Azure; the infrastructure makes it, with the rule that deletes old ones (`deploy/tofu/modules/storage`). */
export const ERASURES_EXPORT_CONTAINER = 'erasures-export';

async function openStore(config: ErasuresExportConfig): Promise<ErasuresExportStorePort> {
  switch (config.kind) {
    case 'folder':
      return new FsErasuresExportStore(config.dir);
    case 'azure-blob': {
      const { AzureBlobErasuresExportStore, openBlobService } =
        await import('@prometheus/infra-adapters/azure');
      return new AzureBlobErasuresExportStore(
        openBlobService(config.accountUrl, config.identityClientId).getContainerClient(
          ERASURES_EXPORT_CONTAINER,
        ),
      );
    }
  }
}

/** The one place of the core that knows where a deployment keeps its erasure exports: the server, the export on demand and the replay of a restore all open it here. */
export async function openErasuresExport(
  config: ErasuresExportConfig,
  secrets: SecretsPort,
): Promise<ErasuresExportAccess> {
  return {
    store: await openStore(config),
    passphrase: await secrets.getSecret('erasures_export_passphrase'),
  };
}
