// A TEST-ONLY listener that runs INSIDE a built core or ops-api image (mounted read-only, started with `--entrypoint node`): the image's own `@prometheus/serve` and file secrets reader, the same
// `productionListener` and `startManagedServer` the production entries call, around a stub app. It exists because the real entries need a database; what the image tests prove here is the listener
// (TLS only, one bind address, the leaf checks, the drain) as it ships in each image. Never part of an image.
/* global Response -- the fetch API of Node, which the production entries use through hono */
import { readFileSync } from 'node:fs';
import { console } from 'node:console';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { URL, pathToFileURL } from 'node:url';

const load = (path) => import(pathToFileURL(path).href);
const serve = await load('/app/node_modules/@prometheus/serve/dist/index.js');
// the web-ssr image carries the secrets reader as its own package; the core and ops-api images reach it through infra-adapters
const files = await load('/app/node_modules/@prometheus/secrets-file/dist/index.js').catch(() =>
  load('/app/node_modules/@prometheus/infra-adapters/dist/file-secrets/index.js'),
);
const env = process.env;
const out = (event) => console.log(JSON.stringify(event));

serve.runEntry(env.SERVICE_NAME, async () => {
  const secrets = files.openSecrets({ kind: 'dir', dir: env.SECRETS_DIR }, serve.TLS_SECRET_NAMES);
  const listener = await serve.productionListener({
    service: env.SERVICE_NAME,
    profile: 'self-hosted',
    bindAddress: env.HTTP_BIND_ADDRESS,
    secrets,
  });

  const wiki = env.WIKI_FIXTURE ? JSON.parse(readFileSync(env.WIKI_FIXTURE, 'utf8')) : {};
  let wikiDelayMs = 0;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const server = await serve.startManagedServer({
    service: env.SERVICE_NAME,
    app: serve.fetchApp(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/__delay') {
        wikiDelayMs = Number(url.searchParams.get('ms') ?? '0');
        return new Response('ok');
      }
      if (url.pathname === '/slow-webhook' && request.method === 'POST') {
        out({ event: 'WEBHOOK_STARTED' });
        await sleep(3000);
        out({ event: 'WEBHOOK_ANSWERED' });
        return new Response('done');
      }
      const hit = request.method === 'GET' ? wiki[url.pathname + url.search] : undefined;
      if (hit !== undefined) {
        await sleep(wikiDelayMs);
        return new Response(JSON.stringify(hit.body), {
          status: hit.status,
          headers: {
            'content-type': 'application/json',
            ...(hit.cacheControl ? { 'cache-control': hit.cacheControl } : {}),
          },
        });
      }
      return Response.json({
        service: env.SERVICE_NAME,
        method: request.method,
        url: url.pathname + url.search,
        headers: Object.fromEntries(request.headers),
      });
    }),
    transport: listener.transport,
    port: Number(env.PORT),
    hostname: listener.hostname,
    checks: [{ name: 'stub', check: () => Promise.resolve() }],
    jobs: [{ name: 'tick', intervalMs: 200, run: () => sleep(10), onError: () => undefined }],
    stopClaiming: async () => out({ event: 'CLAIMS_STOPPED' }),
    closeRuntime: async () => out({ event: 'RUNTIME_CLOSED' }),
    log: out,
  });
  serve.endProcessOnSignals(server);
});
