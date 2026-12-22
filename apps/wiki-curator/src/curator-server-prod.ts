#!/usr/bin/env node
import { deploymentMarkerCheck, runEntry } from '@prometheus/boot';
import { loadProdCuratorConfig } from '@prometheus/config';
import { openSecrets } from '@prometheus/secrets-file';
import { openModelRouter, openRequestServer, openWikiServices } from './bootstrap.js';
import { curatorSecretNames, openProdRuntime } from './composition/prod.js';
import { logEvent } from './curator/log.js';
import { assertEgressIsolated, watchIsolation } from './ops/egress-isolation.js';
import { Heartbeat, HEARTBEAT_PATH } from './ops/heartbeat.js';
import { SERVE_LOOPS, SERVE_INTERVAL_MS, SHUTDOWN_GRACE_MS, serveRequestLoops } from './ops/serve-loops.js';

/**
 * The PRODUCTION wiki-curator entry (the one process of the `curator` image): `serve-requests` and nothing else. It loads `loadProdCuratorConfig`, on self-hosted first proves it runs behind the egress
 * rules of its network namespace (and ends at once when that stops being true), reads its secrets only through the production reader with its own allow-list, proves Postgres, the snapshot store and
 * Valkey over TLS, refuses a deployment marker that contradicts `VENDOR_MODE`, then serves until SIGTERM. It has no listener: liveness is the heartbeat file.
 */

/** The longest a stop may take: the grace the loops give a run in flight plus the closing of the runtime, inside the 30 s a supervisor waits. */
const STOP_DEADLINE_MS = SHUTDOWN_GRACE_MS + 4_000;

async function main(): Promise<void> {
  const stop = new AbortController();
  // installed before anything is opened: as the first process of a container, an unhandled SIGTERM would simply be ignored
  const onSignal = (signal: NodeJS.Signals): void => {
    logEvent({ service: 'wiki-curator', event: 'DRAIN_START', reason: signal });
    stop.abort();
    setTimeout(() => process.exit(1), STOP_DEADLINE_MS);
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  const heartbeat = new Heartbeat(HEARTBEAT_PATH, SERVE_LOOPS);
  heartbeat.clear();

  const config = loadProdCuratorConfig(process.env);
  // T8 P6-6: before any secret is read or any connection made. Azure has its own egress control (P16) and is refused by the composition below until then
  if (config.profile === 'self-hosted') {
    await assertEgressIsolated();
    logEvent({ service: 'wiki-curator', event: 'EGRESS_ISOLATION_PROVEN' });
    void watchIsolation({
      signal: stop.signal,
      // no grace: a run in flight must not continue without the rules, and without a network it cannot
      onBreach: (reason) => {
        logEvent({ service: 'wiki-curator', event: 'EGRESS_ISOLATION_LOST', severity: 'P1', reason });
        process.exit(1);
      },
    });
  }
  const secrets = openSecrets(config.secrets, curatorSecretNames(config));
  const { runtime, cache } = await openProdRuntime(
    config,
    secrets,
    deploymentMarkerCheck(config.deployment.vendorMode),
  );
  const services = openWikiServices(runtime, cache);
  const router = await openModelRouter(runtime, config.ai);
  const server = await openRequestServer(runtime, services, router);

  logEvent({ service: 'wiki-curator', event: 'CURATOR_SERVING' });
  await serveRequestLoops({
    inbox: server.processor,
    runs: server.executor,
    signal: stop.signal,
    intervalMs: SERVE_INTERVAL_MS,
    onPass: (loop) => heartbeat.passed(loop),
    log: logEvent,
  });
  await server.close();
  await services.close();
  await runtime.close();
  logEvent({ service: 'wiki-curator', event: 'DRAIN_DONE' });
  process.exit(0);
}

runEntry('wiki-curator', main);
