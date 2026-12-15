// T7 M-A2: replays fixtures/wiki-api.json (recorded from a real core by wiki-api-record.ts) as the public wiki API, for the SSR wiki
// specs where no core runs (CI). Exact path + query match; anything else is the core's own uniform 404 problem. Local runs can point the
// SSR at a real core instead (WIKI_E2E_API_ORIGIN, playwright.config.ts).
//   node --import tsx support/wiki-api-replay.ts <port>
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const port = Number(process.argv[2]);
const recorded = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'wiki-api.json'), 'utf8'),
) as Record<string, { status: number; cacheControl: string | null; body: unknown }>;
const NOT_FOUND = {
  type: 'urn:prometheus:problem:not-found',
  title: 'Not found',
  status: 404,
  code: 'NOT_FOUND',
};

createServer((request, response) => {
  const hit = request.method === 'GET' ? recorded[request.url ?? ''] : undefined;
  if (hit === undefined) {
    response.writeHead(404, { 'content-type': 'application/problem+json' }).end(JSON.stringify(NOT_FOUND));
    return;
  }
  response
    .writeHead(hit.status, {
      'content-type': 'application/json',
      ...(hit.cacheControl === null ? {} : { 'cache-control': hit.cacheControl }),
    })
    .end(JSON.stringify(hit.body));
}).listen(port, '127.0.0.1');
