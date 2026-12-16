#!/usr/bin/env node
import { serve } from '@hono/node-server';
import { loadAiConfig, loadCoreConfig } from '@prometheus/config';
import { openDevRuntime } from './composition/dev.js';
import { FileSecretsAdapter } from '@prometheus/infra-adapters/local';
import {
  clockDevRoutes,
  requirementLineDevRoutes,
  mailDevRoutes,
  quoteDevRoutes,
  stripeFaultDevRoutes,
  stripeFakeDevRoutes,
  telegramDevRoutes,
} from './composition/dev-routes.js';
import { buildApp } from './http/app.js';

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
  const server = serve({ fetch, port: config.httpPort, hostname: '127.0.0.1' }, (info) =>
    console.log(JSON.stringify({ service: 'core', listening: `http://127.0.0.1:${info.port}` })),
  );
  // COMMERCE_DRIVE: the settlement workers run in this process (4 per replica, 1 reserved for payments / disputes)
  runtime.commerce.driver.start();
  // the 60 s sweep (A1 isolated jobs): voice reconcile / re-drive, TTL + tombstone purges, WF-21 due timers
  let sweeping = false;
  const timer =
    config.sweepIntervalMs > 0
      ? setInterval(() => {
          if (sweeping) return;
          sweeping = true;
          runtime
            .sweep()
            .then((report) => console.log(JSON.stringify({ service: 'core', event: 'SWEEP', ...report })))
            .catch((error: unknown) =>
              console.error(
                JSON.stringify({
                  service: 'core',
                  event: 'SWEEP_FAILED',
                  error: error instanceof Error ? error.name : 'unknown',
                }),
              ),
            )
            .finally(() => {
              sweeping = false;
            });
        }, config.sweepIntervalMs)
      : undefined;
  let dispatching = false;
  const outboxTimer =
    config.outboxIntervalMs > 0
      ? setInterval(() => {
          if (dispatching) return;
          dispatching = true;
          runtime.msg.dispatcher
            .runOnce()
            .catch((error: unknown) =>
              console.error(
                JSON.stringify({
                  service: 'core',
                  event: 'OUTBOX_DISPATCH_FAILED',
                  error: error instanceof Error ? error.name : 'unknown',
                }),
              ),
            )
            .finally(() => {
              dispatching = false;
            });
        }, config.outboxIntervalMs)
      : undefined;
  // the telemetry drain (ENG-T6 5.2: every 3 s): `telemetry:ingest` -> `tel.*` as `telemetry_writer`
  let draining = false;
  const drain = runtime.telemetry.drain;
  const telemetryTimer =
    config.telemetryDrainIntervalMs > 0
      ? setInterval(() => {
          if (draining) return;
          draining = true;
          drain
            .drainOnce()
            .catch((error: unknown) =>
              console.error(
                JSON.stringify({
                  service: 'core',
                  event: 'TELEMETRY_DRAIN_FAILED',
                  severity: 'P3',
                  error: error instanceof Error ? error.name : 'unknown',
                }),
              ),
            )
            .finally(() => {
              draining = false;
            });
        }, config.telemetryDrainIntervalMs)
      : undefined;
  const stop = (): void => {
    if (telemetryTimer !== undefined) clearInterval(telemetryTimer);
    if (timer !== undefined) clearInterval(timer);
    if (outboxTimer !== undefined) clearInterval(outboxTimer);
    server.close();
    void runtime.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
  process.exitCode = 1;
});
