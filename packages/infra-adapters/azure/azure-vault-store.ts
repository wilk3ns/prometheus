import { Readable } from 'node:stream';
import { RestError, type BlobServiceClient } from '@azure/storage-blob';
import type {
  PresignRequest,
  VaultBlobStorePort,
  VaultBucket,
  VaultObjectStreamPort,
} from '@prometheus/infra-ports';
import { blobUrl, UserDelegationSigner } from './user-delegation-sas.js';

export interface AzureVaultStoreOptions {
  readonly service: BlobServiceClient;
  /** What a BROWSER resolves (`https://blob.<domain>`, the edge): the account itself has no public endpoint. */
  readonly publicEndpoint: string;
  /** What the sandbox reaches: the account's own name, answered by its private endpoint. */
  readonly accountEndpoint: string;
  readonly quarantineBucket: string;
  readonly cleanVaultBucket: string;
  readonly exportsBucket: string;
  readonly now?: () => number;
}

/** Yields `body` and fails unless it is exactly `length` bytes: a short or long archive must never be committed. */
async function* exactly(body: AsyncIterable<Uint8Array>, length: number): AsyncGenerator<Uint8Array> {
  let seen = 0;
  for await (const chunk of body) {
    seen += chunk.byteLength;
    if (seen > length) throw new RangeError('the export is longer than its declared length');
    yield chunk;
  }
  if (seen !== length) throw new RangeError('the export is shorter than its declared length');
}

/** Azure Blob {@link VaultBlobStorePort} and {@link VaultObjectStreamPort} (ADR-S-T8-09). Links are user-delegation SAS; the process's own reads and writes use its managed identity. */
export class AzureVaultBlobStore implements VaultBlobStorePort, VaultObjectStreamPort {
  private readonly signer: UserDelegationSigner;
  private readonly buckets: Readonly<Record<VaultBucket, string>>;

  constructor(private readonly options: AzureVaultStoreOptions) {
    this.signer = new UserDelegationSigner(options.service, options.now);
    this.buckets = {
      quarantine: options.quarantineBucket,
      'clean-vault': options.cleanVaultBucket,
      exports: options.exportsBucket,
    };
  }

  async presign(request: PresignRequest): Promise<string> {
    const container = this.buckets[request.bucket];
    const signedHeaders = {
      ...(request.contentType === undefined ? {} : { 'content-type': request.contentType }),
      ...(request.contentLength === undefined ? {} : { 'content-length': String(request.contentLength) }),
    };
    const sas = await this.signer.sign({
      container,
      blob: request.key,
      op: request.op,
      ttlSeconds: request.ttlSeconds,
      ...(request.op === 'PUT' && Object.keys(signedHeaders).length > 0
        ? { requestHeaders: signedHeaders }
        : {}),
      ...(request.op === 'GET'
        ? {
            response: {
              ...(request.downloadName === undefined
                ? {}
                : { disposition: `attachment; filename="${request.downloadName}"` }),
              ...(request.responseContentType === undefined
                ? {}
                : { contentType: request.responseContentType }),
            },
          }
        : {}),
    });
    const endpoint =
      request.audience === 'CLIENT' ? this.options.publicEndpoint : this.options.accountEndpoint;
    return blobUrl(endpoint, container, request.key, sas);
  }

  async readCleanVault(key: string): Promise<AsyncIterable<Uint8Array>> {
    const { readableStreamBody } = await this.blob('clean-vault', key).download();
    if (!(readableStreamBody instanceof Readable))
      throw new Error('the object store answered a body that is not a Node stream');
    return readableStreamBody;
  }

  async putExport(key: string, body: AsyncIterable<Uint8Array>, contentLength: number): Promise<void> {
    // one Put Blob: nothing exists until its last byte arrived. A retry of the SDK gets a spent iterator, which `exactly` fails.
    await this.blob('exports', key).upload(() => Readable.from(exactly(body, contentLength)), contentLength, {
      blobHTTPHeaders: { blobContentType: 'application/zip' },
    });
  }

  async head(bucket: VaultBucket, key: string): Promise<{ readonly sizeBytes: number } | undefined> {
    try {
      return { sizeBytes: (await this.blob(bucket, key).getProperties()).contentLength ?? 0 };
    } catch (error) {
      if (error instanceof RestError && error.statusCode === 404) return undefined;
      throw error;
    }
  }

  private blob(bucket: VaultBucket, key: string) {
    return this.options.service.getContainerClient(this.buckets[bucket]).getBlockBlobClient(key);
  }
}
