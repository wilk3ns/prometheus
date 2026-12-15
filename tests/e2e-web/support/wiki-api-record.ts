// T7 M-A2: records the public wiki API of a REAL core (`GET /api/v1/wiki/*`, apps/core wikipub) into fixtures/wiki-api.json, so the
// browser specs can replay it where no core runs (CI). Every route the SSR pages call is recorded with its status, Cache-Control and
// body; the replay (wiki-api-replay.ts) answers anything unrecorded with the core's own 404. Recorded from the golden PoliMi / WUT
// records (official university data; no student data) with one WUT programme QUARANTINED, so the 404 of a quarantined node is the real one.
// R1 (ce8a85e): responses are the allow-listed contracts `public-wiki` shapes (no `rules` / `general_rules`), plus the programme index.
//   node --import tsx support/wiki-api-record.ts <core-origin>
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const origin = process.argv[2];
if (origin === undefined || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
  throw new Error('usage: wiki-api-record.ts http://127.0.0.1:<port> (a loopback core only)');

interface Recorded {
  readonly status: number;
  readonly cacheControl: string | null;
  readonly body: unknown;
}
const out: Record<string, Recorded> = {};

async function record(path: string): Promise<unknown> {
  const response = await fetch(new URL(path, origin));
  const body: unknown = await response.json();
  out[path] = { status: response.status, cacheControl: response.headers.get('cache-control'), body };
  return body;
}

const countries = (await record('/api/v1/wiki/countries')) as { countries: { iso2: string }[] };
const universities: { key: string; slug: string }[] = [];
for (let after: string | null = null; ;) {
  const query = new URLSearchParams({ limit: '100', ...(after === null ? {} : { after }) });
  const page = (await record(`/api/v1/wiki/universities?${query.toString()}`)) as {
    universities: { key: string; slug: string }[];
    next_after: string | null;
  };
  universities.push(...page.universities);
  if (page.next_after === null) break;
  after = page.next_after;
}
// R1: the sitemaps read the programme index (keyset pages of 1000, exactly as src/wiki/api.ts asks for them)
for (let after: string | null = null; ;) {
  const query = new URLSearchParams({ limit: '1000', ...(after === null ? {} : { after }) });
  const page = (await record(`/api/v1/wiki/program-index?${query.toString()}`)) as {
    next_after: string | null;
  };
  if (page.next_after === null) break;
  after = page.next_after;
}
for (const iso2 of new Set(countries.countries.map((c) => c.iso2)))
  await record(
    `/api/v1/wiki/universities?${new URLSearchParams({ limit: '100', country: iso2 }).toString()}`,
  );
for (const u of universities) {
  const detail = (await record(`/api/v1/wiki/universities/${u.slug}`)) as {
    programs: { key: string; slug: string }[];
  };
  await record(`/api/v1/wiki/universities/${encodeURIComponent(u.key)}`);
  for (const p of detail.programs) {
    await record(`/api/v1/wiki/programs/${p.slug}`);
    await record(`/api/v1/wiki/programs/${encodeURIComponent(p.key)}`);
  }
}
const file = join(import.meta.dirname, 'fixtures', 'wiki-api.json');
writeFileSync(file, `${JSON.stringify(out, null, 1)}\n`);
console.log(`recorded ${String(Object.keys(out).length)} responses into ${file}`);
