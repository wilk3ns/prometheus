import { loadOpsConfig } from '@prometheus/config';
import { connectAsOps, type Database } from '@prometheus/db';
import { FileSecretsAdapter } from '@prometheus/infra-adapters/local';
import { StripePayments } from '@prometheus/infra-adapters/stripe';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import {
  ObligationResolver,
  ObligationWriter,
  createResolutionStore,
  guardPaymentsAgainstL0,
} from '../modules/commerce/index.js';

/**
 * Composition of the ops CLI (ENG-T4 §4.4): the ops LOGIN role (member of `ops_admin`, never `app_core`), the real
 * Stripe adapter behind the no-vendor-call-under-L0 guard, and the resolver. One pool of two connections.
 */
export async function composeObligationResolver(
  env: Readonly<Record<string, string | undefined>>,
  log: (event: Record<string, unknown>) => void,
): Promise<{ readonly resolver: ObligationResolver; readonly db: Database }> {
  const config = loadOpsConfig(env);
  const secrets = new FileSecretsAdapter(config.secretsDir);
  const db = await connectAsOps({
    host: config.postgres.host,
    port: config.postgres.port,
    database: config.postgres.database,
    user: config.postgres.user,
    password: config.postgres.password,
    sslmode: config.postgres.sslmode,
    applicationName: 'ops-resolve-obligation',
    maxConnections: 2,
  });
  const payments = guardPaymentsAgainstL0(
    new StripePayments({
      secretKey: await secrets.getSecret('stripe_secret_key'),
      webhookSecret: await secrets.getSecret('stripe_webhook_secret'),
    }),
  );
  const ids = createUuidV7Generator(systemClock);
  const writer = new ObligationWriter(ids, log);
  return {
    resolver: new ObligationResolver({
      store: createResolutionStore({ db, writer, ids, log }),
      payments,
      writer,
      ids,
      log,
    }),
    db,
  };
}
