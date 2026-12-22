import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  MAX_READ_LINK_TTL_SECONDS,
  MIN_READ_LINK_TTL_SECONDS,
  assertReadableMime,
  type ReadLinkRequest,
  type VaultBlobReaderPort,
} from '@prometheus/infra-ports';
import { buildS3Client } from './s3-client.js';

export interface S3VaultReaderOptions {
  /** The host the link is signed for: the one the person who downloads resolves (`https://blob.<domain>`). */
  readonly endpoint: string;
  readonly region: string;
  /** A user that may GET on the clean bucket and nothing else (ADR-S-T8-06, `ops-read`). */
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly cleanVaultBucket: string;
}

const SAFE_FILENAME = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * MinIO / S3 {@link VaultBlobReaderPort}. Signing is local computation (SigV4 query signing): no request is ever made from here, so this class needs no CA and no reachable store. It has one method on
 * purpose: nothing that holds it can list, write or delete.
 */
export class S3VaultBlobReader implements VaultBlobReaderPort {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(options: S3VaultReaderOptions) {
    this.client = buildS3Client(
      {
        endpoint: options.endpoint,
        region: options.region,
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
      },
      // a presigned URL must carry only what the holder can reproduce
      { requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' },
    );
    this.bucket = options.cleanVaultBucket;
  }

  async readLink(request: ReadLinkRequest): Promise<string> {
    const { ttlSeconds, filename, mime, key } = request;
    if (
      !Number.isInteger(ttlSeconds) ||
      ttlSeconds < MIN_READ_LINK_TTL_SECONDS ||
      ttlSeconds > MAX_READ_LINK_TTL_SECONDS
    )
      throw new RangeError(
        `read link ttl must be ${MIN_READ_LINK_TTL_SECONDS}..${MAX_READ_LINK_TTL_SECONDS} whole seconds`,
      );
    if (!SAFE_FILENAME.test(filename)) throw new RangeError('read link filename has a forbidden character');
    assertReadableMime(mime);
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentDisposition: `attachment; filename="${filename}"`,
        // the checked type, not whatever the object was stored with
        ResponseContentType: mime,
        ResponseCacheControl: 'no-store',
      }),
      { expiresIn: ttlSeconds },
    );
  }

  destroy(): void {
    this.client.destroy();
  }
}
