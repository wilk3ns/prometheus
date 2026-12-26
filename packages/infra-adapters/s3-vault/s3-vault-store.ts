import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import {
  MAX_PRESIGN_TTL_SECONDS,
  type PresignGetRequest,
  type PresignPutRequest,
  type PutLink,
  type VaultBlobStorePort,
  type VaultBucket,
  type VaultObjectStreamPort,
} from '@prometheus/infra-ports';
import { buildS3Client } from './s3-client.js';

function assertTtl(ttlSeconds: number): void {
  if (ttlSeconds < 1 || ttlSeconds > MAX_PRESIGN_TTL_SECONDS)
    throw new RangeError(`presign ttl must be 1..${MAX_PRESIGN_TTL_SECONDS} seconds`);
}

export interface S3VaultStoreOptions {
  /** What a BROWSER resolves (`https://blob.<domain>`): the host a CLIENT presign is signed for. */
  readonly publicEndpoint: string;
  /** What THIS process uses for its own reads, writes and heads (`https://minio:9000`): a container cannot reach a `*.localhost` public name (F-10). */
  readonly internalEndpoint: string;
  /** What the air-gapped sandbox reaches the store at (`https://minio:9000` on `sbx_internal`): the host a SANDBOX presign is signed for. */
  readonly sandboxEndpoint: string;
  /** The CA of the store's certificate for the two server-side clients (the stack CA); unset = the system roots. */
  readonly caPath?: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly quarantineBucket: string;
  readonly cleanVaultBucket: string;
  readonly exportsBucket: string;
}

/**
 * MinIO / S3 {@link VaultBlobStorePort}. Presigning is local computation (SigV4 query signing): no request is made, and a URL
 * is only valid for the host it was signed for, so there is one client per audience. The server-side calls (`readCleanVault`, `putExport`, `head`) use a
 * third client on the INTERNAL endpoint, because the public one is a name only a browser can resolve.
 */
export class S3VaultBlobStore implements VaultBlobStorePort, VaultObjectStreamPort {
  private readonly clients: Record<'CLIENT' | 'SANDBOX' | 'INTERNAL', S3Client>;
  private readonly buckets: Record<VaultBucket, string>;

  constructor(options: S3VaultStoreOptions) {
    const make = (endpoint: string, caPath: string | undefined) =>
      buildS3Client(
        {
          endpoint,
          region: options.region,
          accessKeyId: options.accessKeyId,
          secretAccessKey: options.secretAccessKey,
          ...(caPath === undefined ? {} : { caPath }),
        },
        // a presigned URL must carry only what the holder can reproduce: no SDK-computed checksum of an empty body
        { requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' },
      );
    this.clients = {
      // the two presign clients never make a request, so they need no CA
      CLIENT: make(options.publicEndpoint, undefined),
      SANDBOX: make(options.sandboxEndpoint, undefined),
      INTERNAL: make(options.internalEndpoint, options.caPath),
    };
    this.buckets = {
      quarantine: options.quarantineBucket,
      'clean-vault': options.cleanVaultBucket,
      exports: options.exportsBucket,
    };
  }

  async presignGet(request: PresignGetRequest): Promise<string> {
    assertTtl(request.ttlSeconds);
    return getSignedUrl(
      this.clients[request.audience],
      new GetObjectCommand({
        Bucket: this.buckets[request.bucket],
        Key: request.key,
        ...(request.downloadName === undefined
          ? {}
          : { ResponseContentDisposition: `attachment; filename="${request.downloadName}"` }),
        ...(request.responseContentType === undefined
          ? {}
          : { ResponseContentType: request.responseContentType }),
        // a signed link to an applicant's document is never cached by a browser, a proxy or the edge
        ResponseCacheControl: 'no-store',
      }),
      { expiresIn: request.ttlSeconds },
    );
  }

  async presignPut(request: PresignPutRequest): Promise<PutLink> {
    assertTtl(request.ttlSeconds);
    const url = await getSignedUrl(
      this.clients[request.audience],
      new PutObjectCommand({
        Bucket: this.buckets[request.bucket],
        Key: request.key,
        ...(request.contentType === undefined ? {} : { ContentType: request.contentType }),
        ...(request.contentLength === undefined ? {} : { ContentLength: request.contentLength }),
      }),
      {
        expiresIn: request.ttlSeconds,
        // the declared content-type / content-length are SIGNED when given: the upload cannot change type or size
        signableHeaders: new Set([
          ...(request.contentType === undefined ? [] : ['content-type']),
          ...(request.contentLength === undefined ? [] : ['content-length']),
        ]),
      },
    );
    return { url, headers: request.contentType === undefined ? {} : { 'content-type': request.contentType } };
  }

  async readCleanVault(key: string): Promise<AsyncIterable<Uint8Array>> {
    const r = await this.clients.INTERNAL.send(
      new GetObjectCommand({ Bucket: this.buckets['clean-vault'], Key: key }),
    );
    if (!(r.Body instanceof Readable))
      throw new Error('the object store answered a body that is not a Node stream');
    return r.Body;
  }

  async putExport(key: string, body: AsyncIterable<Uint8Array>, contentLength: number): Promise<void> {
    await this.clients.INTERNAL.send(
      new PutObjectCommand({
        Bucket: this.buckets.exports,
        Key: key,
        Body: Readable.from(body),
        ContentLength: contentLength,
        ContentType: 'application/zip',
      }),
    );
  }

  async head(bucket: VaultBucket, key: string): Promise<{ readonly sizeBytes: number } | undefined> {
    try {
      const r = await this.clients.INTERNAL.send(
        new HeadObjectCommand({ Bucket: this.buckets[bucket], Key: key }),
      );
      return { sizeBytes: r.ContentLength ?? 0 };
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) return undefined;
      throw error;
    }
  }

  destroy(): void {
    this.clients.CLIENT.destroy();
    this.clients.SANDBOX.destroy();
    this.clients.INTERNAL.destroy();
  }
}
