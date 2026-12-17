import { S3VaultBlobStore as ThreeEndpointVaultStore } from '../s3-vault/index.js';

/** The two-endpoint options of the dev stack, kept for one tranche (ADR-S-T8-02 "thin re-exports"). */
export interface S3VaultStoreOptions {
  /** The endpoint a browser / the host reaches the store at: on the dev stack it serves as the public AND the internal endpoint. */
  readonly endpoint: string;
  /** The endpoint the air-gapped sandbox reaches it at (`http://minio:9000`). */
  readonly sandboxEndpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly quarantineBucket: string;
  readonly cleanVaultBucket: string;
  readonly exportsBucket: string;
}

/** The vault store as the dev composition builds it: one host-reachable endpoint plus the sandbox's. T8 P4's production composition passes all three endpoints to the `s3-vault` class. T8 P19 removes this. */
export class S3VaultBlobStore extends ThreeEndpointVaultStore {
  constructor(options: S3VaultStoreOptions) {
    const { endpoint, ...rest } = options;
    super({ ...rest, publicEndpoint: endpoint, internalEndpoint: endpoint });
  }
}
