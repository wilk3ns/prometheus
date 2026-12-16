import { readFileSync } from 'node:fs';
import { endProcessOnSignals, tlsOnly, validateListenerTls } from '@prometheus/serve';
import { loadWebSsrConfig } from '../../src/config.js';
import { startWebSsr } from '../../src/server.js';

/**
 * The child of the real-bundle tests: the REAL `startWebSsr` (bundle, wrapped handler, managed server, TLS listener) with the leaf the test issued. Everything it needs comes from the environment the
 * test sets: `SSR_CERT`, `SSR_KEY`, `SSR_BUNDLE`, `SSR_PORT` and the production variables (`PUBLIC_SITE_ORIGIN`, `WIKI_API_ORIGIN`, `CLIENT_IP_HEADER`). `SSR_PLAIN_ORIGIN=1` skips the https-only rule of the
 * loader for the wiki origin (the test's core stand-in speaks plain HTTP on loopback; the real hop is TLS, proved by the image tests).
 */
const env = process.env;
const config = loadWebSsrConfig({
  INFRA_PROFILE: 'self-hosted',
  PUBLIC_SITE_ORIGIN: env['PUBLIC_SITE_ORIGIN'],
  WIKI_API_ORIGIN: env['SSR_PLAIN_ORIGIN'] === '1' ? 'https://placeholder.test' : env['WIKI_API_ORIGIN'],
  CLIENT_IP_HEADER: env['CLIENT_IP_HEADER'],
  NODE_EXTRA_CA_CERTS: '/placeholder-ca.pem',
  SECRETS_DIR: '/placeholder-secrets',
  WEB_SSR_HTTP_PORT: '7111',
});
const tls = validateListenerTls({
  cert: readFileSync(env['SSR_CERT'] ?? '', 'utf8'),
  key: readFileSync(env['SSR_KEY'] ?? '', 'utf8'),
  serviceName: 'web-ssr',
  now: new Date(),
});
const server = await startWebSsr({
  config: { ...config, port: Number(env['SSR_PORT'] ?? '0') },
  bundle: env['SSR_BUNDLE'] ?? '',
  transport: tlsOnly(tls),
  hostname: '127.0.0.1',
  log: (event) => console.log(JSON.stringify(event)),
});
endProcessOnSignals(server);
