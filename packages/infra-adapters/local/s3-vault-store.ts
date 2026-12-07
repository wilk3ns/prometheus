import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  MAX_PRESIGN_TTL_SECONDS,
  type PresignRequest,
  type VaultBlobStorePort,
  type VaultBucket,
} from '@prometheus/infra-ports';

export interface S3VaultStoreOptions {
  /** The endpoint a browser / the host reaches the store at. */
  readonly endpoint: string;
  /** The endpoint the air-gapped sandbox reaches it at (`http://minio:9000`). */
  readonly sandboxEndpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly quarantineBucket: string;
  readonly cleanVaultBucket: string;
}

/**
 * MinIO / S3 {@link VaultBlobStorePort}. Presigning is local computation (SigV4 query signing): no request is made, and a URL
 * is only valid for the host it was signed for, so there is one client per audience.
 */
export class S3VaultBlobStore implements VaultBlobStorePort {
  private readonly clients: Record<'CLIENT' | 'SANDBOX', S3Client>;
  private readonly buckets: Record<VaultBucket, string>;

  constructor(options: S3VaultStoreOptions) {
    const make = (endpoint: string) =>
      new S3Client({
        endpoint,
        region: options.region,
        forcePathStyle: true,
        // a presigned URL must carry only what the holder can reproduce: no SDK-computed checksum of an empty body
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey },
      });
    this.clients = { CLIENT: make(options.endpoint), SANDBOX: make(options.sandboxEndpoint) };
    this.buckets = { quarantine: options.quarantineBucket, 'clean-vault': options.cleanVaultBucket };
  }

  async presign(request: PresignRequest): Promise<string> {
    if (request.ttlSeconds < 1 || request.ttlSeconds > MAX_PRESIGN_TTL_SECONDS)
      throw new RangeError(`presign ttl must be 1..${MAX_PRESIGN_TTL_SECONDS} seconds`);
    const Bucket = this.buckets[request.bucket];
    const client = this.clients[request.audience];
    if (request.op === 'GET') {
      return getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket,
          Key: request.key,
          ...(request.downloadName === undefined
            ? {}
            : { ResponseContentDisposition: `attachment; filename="${request.downloadName}"` }),
        }),
        { expiresIn: request.ttlSeconds },
      );
    }
    return getSignedUrl(
      client,
      new PutObjectCommand({
        Bucket,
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
  }

  async head(bucket: VaultBucket, key: string): Promise<{ readonly sizeBytes: number } | undefined> {
    try {
      const r = await this.clients.CLIENT.send(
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
  }
}
