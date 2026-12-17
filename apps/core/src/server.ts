#!/usr/bin/env node
import { loadAiConfig } from '@prometheus/config';
import { loadCoreConfig } from '@prometheus/config/dev';
import { openDevRuntime } from './composition/dev.js';
import { FileSecretsAdapter } from '@prometheus/infra-adapters/local';
import {
  clockDevRoutes,
  matchDevRoutes,
  requirementLineDevRoutes,
  mailDevRoutes,
  quoteDevRoutes,
  stripeFaultDevRoutes,
  stripeFakeDevRoutes,
  telegramDevRoutes,
} from './composition/dev-routes.js';
import { buildApp } from './http/app.js';
import { coreJobs, logSweepJobsRegistered } from './serve/core-jobs.js';
import { devReadiness } from './serve/readiness.js';
import { endProcessOnSignals, fetchApp, plainHttp, startManagedServer } from '@prometheus/serve';

/**
 * apps/core entry: Hono on @hono/node-server, loopback only. Before T8 only the local composition (dev.ts) is
 * runnable (`loadCoreConfig` accepts the dev-test profile only); prod.ts is wired and unit-tested, composed in T8.
 */
async function main(): Promise<void> {
  const config = loadCoreConfig(process.env);
  // the provider fake's events come back to this very process unless MAIL_FAKE_WEBHOOK_URL says otherwise (TC-26 section 3)
  const runtime = await openDevRuntime(config, loadAiConfig(process.env), undefined, {
    mailEvents: { defaultWebhookUrl: `http://127.0.0.1:${config.httpPort}/api/v1/webhooks/email/events` },
  });
  const { fetch } = buildApp({
    ...runtime,
    devRoutes: [
      ...matchDevRoutes(runtime.matching),
      ...stripeFakeDevRoutes(runtime.adapters.stripeFake),
      ...clockDevRoutes(runtime),
      ...quoteDevRoutes(runtime.db),
      ...requirementLineDevRoutes(runtime.db),
      ...stripeFaultDevRoutes(runtime.adapters.stripeFake),
      ...telegramDevRoutes(runtime.adapters.telegramFake, runtime.adapters.opsAlertFake),
      ...mailDevRoutes(
        runtime.msg.webhooks,
        await new FileSecretsAdapter(config.secretsDir).getSecret('resend_webhook_secret'),
      ),
    ],
  });
  // COMMERCE_DRIVE: the settlement workers run in this process (4 per replica, 1 reserved for payments / disputes)
  logSweepJobsRegistered(runtime);
  runtime.commerce.driver.start();
  const server = await startManagedServer({
    service: 'core',
    app: fetchApp(fetch),
    transport: plainHttp,
    port: config.httpPort,
    hostname: '127.0.0.1',
    stopClaiming: () => runtime.commerce.driver.stop(),
    checks: devReadiness(runtime),
    jobs: coreJobs(runtime, config),
    closeRuntime: () => runtime.close(),
    log: (event) => console.log(JSON.stringify(event)),
  });
  endProcessOnSignals(server);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
  process.exitCode = 1;
});
