/**
 * Regenerates packages/kernel/src/psl/psl-data.ts from packages/kernel/src/psl/public_suffix_list.dat (R3, ARCHITECT-MC2B-PART2-RULINGS).
 *
 *   pnpm psl:update                              fetch the list from publicsuffix.org, write the .dat, regenerate (NETWORK; a human runs it, the result lands as a reviewed diff)
 *   pnpm psl:update --offline --fetched-at DATE  regenerate from the .dat already in place (no network); DATE is the day the .dat was fetched (YYYY-MM-DD, UTC)
 *
 * The generated header carries the source URL, the fetch date and the sha256 of the .dat; `pnpm psl:verify` recomputes all three.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parsePublicSuffixList, renderPslData } from '../packages/kernel/src/psl/index.js';

const SOURCE_URL = 'https://publicsuffix.org/list/public_suffix_list.dat';
const DAT = fileURLToPath(new URL('../packages/kernel/src/psl/public_suffix_list.dat', import.meta.url));
const DATA = fileURLToPath(new URL('../packages/kernel/src/psl/psl-data.ts', import.meta.url));

const { values } = parseArgs({
  options: { offline: { type: 'boolean', default: false }, 'fetched-at': { type: 'string' } },
  strict: true,
});

let fetchedAt: string;
if (values.offline) {
  fetchedAt = values['fetched-at'] ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fetchedAt)) throw new Error('--offline needs --fetched-at YYYY-MM-DD');
} else {
  const response = await fetch(SOURCE_URL);
  if (!response.ok) throw new Error(`fetching ${SOURCE_URL} failed: HTTP ${response.status}`);
  await writeFile(DAT, Buffer.from(await response.arrayBuffer()));
  fetchedAt = new Date().toISOString().slice(0, 10);
}

const bytes = await readFile(DAT);
const rules = parsePublicSuffixList(bytes.toString('utf8'));
const sha256 = createHash('sha256').update(bytes).digest('hex');
await writeFile(DATA, renderPslData(rules, { sourceUrl: SOURCE_URL, fetchedAt, sha256 }));
console.log(
  JSON.stringify({
    command: 'update-psl',
    icann: rules.icann.length,
    private: rules.private.length,
    fetchedAt,
    sha256,
  }),
);
