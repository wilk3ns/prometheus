import { createHmac } from 'node:crypto';
import type { OpsApiConfig } from '@prometheus/config';
import { connectAsOpsApi, type Database } from '@prometheus/db';
import { SimpleWebAuthnVerifier } from '@prometheus/infra-adapters/webauthn';
import { ValkeyRateLimiter } from '@prometheus/infra-adapters/valkey';
import type { SecretsPort } from '@prometheus/infra-ports';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { buildOpsApp, type BuiltOpsApp } from '../http/ops-app.js';
import { Es256OpsSessionTokens, KyselyAdminStore } from '../modules/admin/index.js';
import { KyselyThreadTakeover } from '../modules/msg/index.js';

export interface OpsApiRuntime extends BuiltOpsApp {
  readonly db: Database;
  close(): Promise<void>;
}

/** The HMAC of a client address under the audit key: the audit log keeps this, never the address. */
export function auditIpHmac(key: string): (ip: string | undefined) => string {
  return (ip) =>
    createHmac('sha256', key)
      .update(ip ?? 'unknown')
      .digest('hex');
}

/**
 * Composition of the ops-api process (TC-19 F-04, `ops-server.ts`): its OWN pool as `ops_api_server` (verified at connect: it inherits `app_core`
 * and `ops_api`, holds NO `ops_admin` membership and is not a wiki_writer), the WebAuthn verifier, the Valkey rate limiter
 * and the `aud = 'ops'` session key. Nothing here is reachable from the public core's composition.
 */
export async function openOpsApi(config: OpsApiConfig, secrets: SecretsPort): Promise<OpsApiRuntime> {
  const db = await connectAsOpsApi({
    host: config.postgres.host,
    port: config.postgres.port,
    database: config.postgres.database,
    user: config.postgres.user,
    password: config.postgres.password,
    sslmode: config.postgres.sslmode,
    applicationName: 'ops-api',
    maxConnections: 5,
  });
  const rateLimit = new ValkeyRateLimiter(config.valkeyUrl);
  const clock = systemClock;
  const ids = createUuidV7Generator(clock);
  const built = buildOpsApp({
    store: new KyselyAdminStore(db),
    verifier: new SimpleWebAuthnVerifier(),
    tokens: await Es256OpsSessionTokens.fromPrivateJwk(
      await secrets.getSecret('ops_session_es256_private_jwk'),
      () => Math.floor(clock.now().getTime() / 1000),
    ),
    rateLimit,
    ids,
    threads: new KyselyThreadTakeover(ids),
    rpId: config.rpId,
    origin: config.origin,
    ipHmac: auditIpHmac(await secrets.getSecret('ops_audit_ip_hmac_key')),
    clientIpHeader: config.clientIpHeader,
  });
  return {
    ...built,
    db,
    async close() {
      await rateLimit.close();
      await db.destroy();
    },
  };
}
