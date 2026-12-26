import { RestError, type ContainerClient } from '@azure/storage-blob';
import {
  ErasuresExportRefusedError,
  assertErasuresExportName,
  erasuresExportsOf,
  type ErasuresExport,
  type ErasuresExportStorePort,
} from '@prometheus/infra-ports';

/** The exports in a container of their own; the client is authenticated with core's managed identity (`openBlobService`). */
export class AzureBlobErasuresExportStore implements ErasuresExportStorePort {
  constructor(private readonly container: ContainerClient) {}

  async put(name: string, bytes: Uint8Array): Promise<void> {
    assertErasuresExportName(name);
    try {
      await this.container.getBlockBlobClient(name).uploadData(bytes, {
        conditions: { ifNoneMatch: '*' },
        blobHTTPHeaders: { blobContentType: 'application/octet-stream' },
      });
    } catch (error) {
      if (error instanceof RestError && (error.statusCode === 409 || error.statusCode === 412))
        throw new ErasuresExportRefusedError('ERASURES_EXPORT_EXISTS', name);
      throw error;
    }
  }

  async list(): Promise<readonly ErasuresExport[]> {
    const names: string[] = [];
    for await (const blob of this.container.listBlobsFlat({ prefix: 'erasures-' })) names.push(blob.name);
    return erasuresExportsOf(names);
  }

  async get(name: string): Promise<Uint8Array> {
    assertErasuresExportName(name);
    return this.container.getBlockBlobClient(name).downloadToBuffer();
  }
}
