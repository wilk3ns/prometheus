/**
 * `pnpm psl:verify` (R3): the generated psl-data.ts is exactly what the vendored public_suffix_list.dat yields (header sha256 = the .dat's sha256, and the
 * whole file regenerates byte for byte), and the list is not stale: a warning after 90 days, a failure after 365.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parsePublicSuffixList, pslAgeVerdict, renderPslData } from '../packages/kernel/src/psl/index.js';
import { PSL_SOURCE } from '../packages/kernel/src/psl/psl-data.js';

const DAT = fileURLToPath(new URL('../packages/kernel/src/psl/public_suffix_list.dat', import.meta.url));
const DATA = fileURLToPath(new URL('../packages/kernel/src/psl/psl-data.ts', import.meta.url));

const problems: string[] = [];
const bytes = await readFile(DAT).catch(() => undefined);
if (bytes === undefined) {
  problems.push('packages/kernel/src/psl/public_suffix_list.dat is not vendored (run pnpm psl:update)');
} else {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (PSL_SOURCE.sha256 !== sha256) {
    problems.push(
      `psl-data.ts header sha256 ${PSL_SOURCE.sha256 || '(placeholder)'} differs from the .dat sha256 ${sha256}`,
    );
  } else {
    const regenerated = renderPslData(parsePublicSuffixList(bytes.toString('utf8')), PSL_SOURCE);
    if (regenerated !== (await readFile(DATA, 'utf8')))
      problems.push('psl-data.ts is not what the .dat generates (run pnpm psl:update --offline)');
  }
  const age = pslAgeVerdict(PSL_SOURCE.fetchedAt, new Date());
  if (age.level === 'WARN')
    console.warn(
      `psl:verify WARN: the list is ${age.ageDays} days old (> 90); refresh it with pnpm psl:update`,
    );
  if (age.level === 'FAIL')
    problems.push(
      `the list fetch date ${PSL_SOURCE.fetchedAt || '(none)'} is stale or invalid (> 365 days, in the future, or not a date)`,
    );
}
if (problems.length > 0) {
  for (const p of problems) console.error(`psl:verify FAIL: ${p}`);
  process.exit(1);
}
console.log(`psl:verify OK (sha256 ${PSL_SOURCE.sha256}, fetched ${PSL_SOURCE.fetchedAt})`);
