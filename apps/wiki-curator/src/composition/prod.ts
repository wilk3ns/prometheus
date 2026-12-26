import type { BootChecks } from '@prometheus/boot';
import { valkeyUrlWithPassword, type CacheConfig, type ProdCuratorConfig } from '@prometheus/config';
import { assertOpsAdminSealedIn, connectAs } from '@prometheus/db';
import { S3BlobStoreAdapter } from '@prometheus/infra-adapters/s3-vault';
import { ValkeyCacheAdapter } from '@prometheus/infra-adapters/valkey';
import type { BlobStorePort, SecretsPort } from '@prometheus/infra-ports';
import { assembleRuntime, type CuratorRuntime } from '../bootstrap.js';
import type { ProvenEgress } from './egress.js';

/**
 * PRODUCTION composition of the wiki-curator (ADR-S-T8-02, -06): Postgres as `wiki_writer` with `verify-full`, the `wiki-snapshots` store as the object store's `curator` user, a `rediss://` Valkey
 * with its password. All three are PROVEN at boot (a wrong CA or a wrong credential ends the process before any work), after the two database checks every production process makes.
 */

/** The one object the boot probe writes and reads: the `curator` user may get and put on `wiki-snapshots` and nothing else, so this is the only way to prove its key and the store's certificate. */
export const BOOT_PROBE_KEY = '_health/curator-boot';

/** The allow-list of secrets this process may read; nothing else is mounted for it. */
export function curatorSecretNames(config: ProdCuratorConfig): readonly string[] {
  return [
    'wiki_writer_db_password',
    'valkey_password',
    ...(config.profile === 'self-hosted' ? ['s3_curator_secret_access_key'] : []),
    ...(config.ai.mode === 'live' ? ['openai_api_key', 'gemini_api_key'] : []),
  ];
}

export interface ProdCuratorRuntime {
  readonly runtime: CuratorRuntime;
  /** For `openWikiServices`: the URL with the password joined in memory, never logged. */
  readonly cache: CacheConfig;
}

/** The `wiki-snapshots` store: MinIO as the `curator` user, or the curator's own blob account with its managed identity (the Azure SDK is loaded only there). */
async function openSnapshotStore(
  config: ProdCuratorConfig,
  secrets: SecretsPort,
): Promise<BlobStorePort & { destroy(): void }> {
  if (config.profile === 'self-hosted')
    return new S3BlobStoreAdapter({
      ...config.s3,
      secretAccessKey: await secrets.getSecret('s3_curator_secret_access_key'),
      bucket: config.snapshotBucket,
    });
  const { AzureBlobStoreAdapter, openBlobService } = await import('@prometheus/infra-adapters/azure');
  const { blobAccountUrl, identityClientId } = config.azure;
  return new AzureBlobStoreAdapter(
    openBlobService(blobAccountUrl, identityClientId).getContainerClient(config.snapshotBucket),
  );
}

export async function proveSnapshotStore(blobs: BlobStorePort): Promise<void> {
  await blobs.putIfAbsent(BOOT_PROBE_KEY, new TextEncoder().encode('curator'), 'text/plain');
  if ((await blobs.get(BOOT_PROBE_KEY)) === undefined)
    throw new Error('the snapshot store did not return the object it accepted');
}

export async function openProdRuntime(
  config: ProdCuratorConfig,
  secrets: SecretsPort,
  bootChecks: BootChecks,
  _egress: ProvenEgress,
): Promise<ProdCuratorRuntime> {
  const db = await connectAs('wiki_writer', {
    ...config.postgres,
    password: await secrets.getSecret('wiki_writer_db_password'),
    applicationName: 'wiki-curator',
  });
  // the database facts that make this process refuse to serve: the rehearsal marker (two-way) and a member of ops_admin that must not exist
  await bootChecks(db);
  await assertOpsAdminSealedIn(db);
  const blobs = await openSnapshotStore(config, secrets);
  await proveSnapshotStore(blobs);
  const cache: CacheConfig = {
    valkeyUrl: valkeyUrlWithPassword(config.valkeyUrl, await secrets.getSecret('valkey_password')),
    ...(config.valkeyCaPath === undefined ? {} : { valkeyCaPath: config.valkeyCaPath }),
  };
  const probe = new ValkeyCacheAdapter(cache.valkeyUrl, cache.valkeyCaPath);
  await probe.ping();
  await probe.close();
  return { runtime: assembleRuntime(config, { db, blobs, secrets }), cache };
}
