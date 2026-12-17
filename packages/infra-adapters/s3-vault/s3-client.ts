import { S3Client } from '@aws-sdk/client-s3';
import { readFileSync } from 'node:fs';
import { Agent } from 'node:https';

/** Everything that makes one S3 client: where, as whom, and which CA signs the store's certificate (the stack CA on self-hosted). */
export interface S3ClientSettings {
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** PKI-STACK root for an https endpoint on our own PKI; unset = the system roots. */
  readonly caPath?: string;
}

/**
 * The one place an S3Client is built (ADR-S-T8-05: Valkey and S3 take an explicit CA). A client for an http endpoint (the dev stack's MinIO) never touches the
 * https agent, so a CA path with an http endpoint is a configuration mistake and is refused here rather than silently ignored.
 */
export function buildS3Client(
  settings: S3ClientSettings,
  extra: {
    readonly requestChecksumCalculation?: 'WHEN_REQUIRED';
    readonly responseChecksumValidation?: 'WHEN_REQUIRED';
  } = {},
): S3Client {
  const https = settings.endpoint.startsWith('https://');
  if (settings.caPath !== undefined && !https) throw new RangeError('an S3 CA path needs an https endpoint');
  return new S3Client({
    endpoint: settings.endpoint,
    region: settings.region,
    forcePathStyle: true,
    ...extra,
    credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
    ...(settings.caPath === undefined
      ? {}
      : { requestHandler: { httpsAgent: new Agent({ ca: readFileSync(settings.caPath) }) } }),
  });
}
