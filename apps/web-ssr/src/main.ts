#!/usr/bin/env node
import { secretsRefusal, openSecrets } from '@prometheus/secrets-file';
import {
  EXIT_REFUSED,
  TLS_SECRET_NAMES,
  endProcessOnSignals,
  productionListener,
  runEntry,
  type BootFailure,
} from '@prometheus/serve';
import { loadWebSsrConfig } from './config.js';
import { startWebSsr } from './server.js';

/** The built web-public server bundle sits beside this file's directory in the image (`/app/dist/main.js`, `/app/web/server/entry.mjs`). */
const BUNDLE = new URL('../web/server/entry.mjs', import.meta.url);

function describeSecretsFailure(service: string, error: unknown): BootFailure | undefined {
  const refusal = secretsRefusal(error);
  return refusal === undefined
    ? undefined
    : { line: { service, event: 'BOOT_REFUSED', ...refusal }, code: EXIT_REFUSED };
}

/**
 * The web-ssr image's one process (ruling P5b-4a): it serves the public wiki's server-rendered pages to the edge and nothing else. Its only secret is its own TLS key (and certificate), read through
 * the secrets port; it holds no API credential. It reads core's public `GET /api/v1/wiki/*` over TLS (`WIKI_API_ORIGIN`, the stack CA in `NODE_EXTRA_CA_CERTS`) and forwards the visitor address
 * the edge wrote in `x-prom-client-ip`, so core throttles the visitor and not this process. The listener is TLS only; there is no plain-HTTP switch.
 */
runEntry(
  'web-ssr',
  async () => {
    const config = loadWebSsrConfig(process.env);
    const secrets = openSecrets(config.secrets, TLS_SECRET_NAMES);
    const listener = await productionListener({
      service: 'web-ssr',
      profile: config.profile,
      bindAddress: config.bindAddress,
      secrets,
    });
    const server = await startWebSsr({
      config,
      bundle: BUNDLE,
      transport: listener.transport,
      hostname: listener.hostname,
      log: (event) => console.log(JSON.stringify(event)),
    });
    endProcessOnSignals(server);
  },
  describeSecretsFailure,
);
