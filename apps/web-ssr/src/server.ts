import type { IncomingMessage, ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { nodeApp, startManagedServer, type ManagedServer, type Transport } from '@prometheus/serve';
import type { WebSsrConfig } from './config.js';

type NodeListener = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;

/** The Astro Node adapter's request listener (`handler` of `server.js`), the one thing the bundle exports once its own autostart is disabled. */
export async function loadBundleHandler(entry: URL | string): Promise<NodeListener> {
  // the adapter's own server (no drain, no /readyz, serves dist/client) must NOT start: this process owns the listener
  process.env['ASTRO_NODE_AUTOSTART'] = 'disabled';
  const url = typeof entry === 'string' ? pathToFileURL(entry) : entry;
  const bundle = (await import(url.href)) as { readonly handler?: unknown };
  if (typeof bundle.handler !== 'function')
    throw new TypeError('the web-public server bundle exports no handler');
  const handler = bundle.handler as (
    request: IncomingMessage,
    response: ServerResponse,
  ) => void | Promise<void>;
  return (request, response) => handler(request, response);
}

const isLiveness = (request: IncomingMessage): boolean => {
  if (request.method !== 'GET') return false;
  try {
    return new URL(request.url ?? '/', 'http://local').pathname === '/healthz';
  } catch {
    return false;
  }
};

/** `/healthz` is liveness and is answered here; every other request is the bundle's. `/readyz` never gets this far: the managed server answers it first. */
export function wrapHandler(handler: NodeListener): NodeListener {
  return (request, response) => {
    if (isLiveness(request)) {
      const body = JSON.stringify({ status: 'ok', service: 'web-ssr' });
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      });
      response.end(body);
      return undefined;
    }
    return handler(request, response);
  };
}

/**
 * Starts the SSR: the bundle behind the managed server (TLS listener, `/readyz`, the 20 s drain). Ready means the bundle and the configuration are loaded; core's state is NOT part of it (a page
 * already answers 503 itself when core is down, and a failing core must not take the SSR out of the edge's rotation).
 */
export async function startWebSsr(input: {
  readonly config: WebSsrConfig;
  readonly bundle: URL | string;
  readonly transport: Transport;
  readonly hostname: string;
  readonly log: (event: Record<string, unknown>) => void;
  readonly drainDeadlineMs?: number;
}): Promise<ManagedServer> {
  const handler = await loadBundleHandler(input.bundle);
  return startManagedServer({
    service: 'web-ssr',
    app: nodeApp(wrapHandler(handler)),
    transport: input.transport,
    port: input.config.port,
    hostname: input.hostname,
    checks: [{ name: 'bundle', check: () => Promise.resolve() }],
    jobs: [],
    closeRuntime: () => Promise.resolve(),
    log: input.log,
    ...(input.drainDeadlineMs === undefined ? {} : { drainDeadlineMs: input.drainDeadlineMs }),
  });
}
