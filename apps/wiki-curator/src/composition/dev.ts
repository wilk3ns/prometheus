import type { WikiCuratorConfig } from '@prometheus/config';
import { connectAs } from '@prometheus/db';
import { FileSecretsAdapter, S3BlobStoreAdapter } from '@prometheus/infra-adapters/local';
import { assembleRuntime, type CuratorRuntime } from '../bootstrap.js';

/** The dev-test composition of the operator CLI and the integration tests. The production entry never reaches this file (dependency rule `prod-entry-never-local`). */

export class UnsupportedProfileError extends Error {
  override readonly name = 'UnsupportedProfileError';
}

export async function openRuntime(config: WikiCuratorConfig): Promise<CuratorRuntime> {
  if (config.profile !== 'dev-test')
    throw new UnsupportedProfileError(
      `INFRA_PROFILE=${config.profile}: this command runs on dev-test only; a deployment runs curator-server-prod`,
    );
  const secrets = new FileSecretsAdapter(config.secretsDir);
  // The curator connects ONLY as wiki_writer; connectAs verifies current_user before returning.
  const db = await connectAs('wiki_writer', {
    ...config.postgres,
    password: await secrets.getSecret('wiki_writer_db_password'),
    applicationName: 'wiki-curator',
  });
  const blobs = new S3BlobStoreAdapter({
    ...config.s3,
    secretAccessKey: await secrets.getSecret('s3_secret_access_key'),
    bucket: config.snapshotBucket,
  });
  return assembleRuntime(config, { db, blobs, secrets });
}
