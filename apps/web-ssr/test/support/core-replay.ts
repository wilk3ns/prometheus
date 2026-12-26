import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A stand-in for core's public wiki API: replays the recorded answers of `tests/e2e-web/support/fixtures/wiki-api.json` (exact path and query; anything else is the core's own 404) and remembers the
 * headers of every request, so a test can prove which headers the SSR sent to core. `delayMs` slows every answer (a wiki render in flight).
 */
const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  'tests',
  'e2e-web',
  'support',
  'fixtures',
  'wiki-api.json',
);
type Recorded = Record<string, { status: number; cacheControl: string | null; body: unknown }>;
const NOT_FOUND = {
  type: 'urn:prometheus:problem:not-found',
  title: 'Not found',
  status: 404,
  code: 'NOT_FOUND',
};

export interface CoreReplay {
  readonly server: Server;
  readonly port: number;
  readonly seen: IncomingHttpHeaders[];
}

export async function startCoreReplay(delayMs = 0): Promise<CoreReplay> {
  const recorded = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Recorded;
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => {
    seen.push(request.headers);
    const hit = request.method === 'GET' ? recorded[request.url ?? ''] : undefined;
    setTimeout(() => {
      if (hit === undefined) {
        response
          .writeHead(404, { 'content-type': 'application/problem+json' })
          .end(JSON.stringify(NOT_FOUND));
        return;
      }
      response
        .writeHead(hit.status, {
          'content-type': 'application/json',
          ...(hit.cacheControl === null ? {} : { 'cache-control': hit.cacheControl }),
        })
        .end(JSON.stringify(hit.body));
    }, delayMs);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the replay has no port');
  return { server, port: address.port, seen };
}
