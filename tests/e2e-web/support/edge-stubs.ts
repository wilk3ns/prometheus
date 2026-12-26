// Throwaway upstreams for the edge specs: stand-ins for the core, the ops-api and the web-public SSR server. Each records every request it
// receives (so a spec can prove WHICH upstream a path reached, and what the edge did to the headers) and answers with that same record.
// `GET /__stub-control/log` and `POST /__stub-control/reset` are its own control plane; the edge forwards neither.
//   `<anything>/__stub/cookie` sets the `__Host-` session cookie for that upstream, `<anything>/__stub/echo` returns what it received.
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { STUB_PORT, stubListenAddress, type UpstreamName } from './edge.ts';

export interface Seen {
  readonly upstream: UpstreamName;
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

const SESSION_COOKIE: Record<UpstreamName, string> = {
  core: '__Host-prom_rt',
  'ops-api': '__Host-ops_session',
  ssr: '__Host-ssr_unused',
};

function stub(name: UpstreamName, port: number): Promise<Server> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = request.url ?? '/';
      if (url === '/__stub-control/log') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(seen));
        return;
      }
      if (url === '/__stub-control/reset') {
        seen.length = 0;
        response.writeHead(204).end();
        return;
      }
      const record: Seen = {
        upstream: name,
        method: request.method ?? 'GET',
        url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      seen.push(record);
      const headers: Record<string, string | string[]> = {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      };
      if (url.endsWith('/__stub/cookie'))
        headers['set-cookie'] =
          `${SESSION_COOKIE[name]}=session-${name}; Path=/; Secure; HttpOnly; SameSite=Strict`;
      response.writeHead(200, headers).end(JSON.stringify(record));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, stubListenAddress(), () => resolve(server));
  });
}

/** Starts the three stubs; resolves with a stop function. Fails (EADDRINUSE) rather than share a port with a real process. */
export async function startStubs(): Promise<() => Promise<void>> {
  const servers = await Promise.all(
    (Object.keys(STUB_PORT) as UpstreamName[]).map((name) => stub(name, STUB_PORT[name])),
  );
  return async () => {
    await Promise.all(
      servers.map((s) => new Promise<void>((done) => (s.closeAllConnections(), s.close(() => done())))),
    );
  };
}

const control = async (name: UpstreamName, path: string, method = 'GET'): Promise<Response> =>
  fetch(`http://${stubListenAddress()}:${String(STUB_PORT[name])}/__stub-control${path}`, { method });

export async function resetStubs(): Promise<void> {
  await Promise.all(
    (Object.keys(STUB_PORT) as UpstreamName[]).map((name) => control(name, '/reset', 'POST')),
  );
}

export async function seenBy(name: UpstreamName): Promise<Seen[]> {
  return (await (await control(name, '/log')).json()) as Seen[];
}

export async function seenByAll(): Promise<Seen[]> {
  return (await Promise.all((Object.keys(STUB_PORT) as UpstreamName[]).map(seenBy))).flat();
}
