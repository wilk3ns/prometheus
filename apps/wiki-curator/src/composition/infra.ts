import type { Database } from '@prometheus/db';
import type { BlobStorePort, SecretsPort } from '@prometheus/infra-ports';

/**
 * The adapters one curator process runs on. `composition/dev.ts` and `composition/prod.ts` each open one; `bootstrap.ts` wires services over it and never chooses an adapter by profile.
 */
export interface CuratorInfra {
  /** Connected as `wiki_writer`, verified. */
  readonly db: Database;
  /** The `wiki-snapshots` store. */
  readonly blobs: BlobStorePort & { destroy(): void };
  readonly secrets: SecretsPort;
}
