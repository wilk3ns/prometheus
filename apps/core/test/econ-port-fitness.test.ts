import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [CARRY-A4][5b] Architecture fitness: `econ.call_budget` / `econ.ai_usage_ledger` are written ONLY by the one
 * transaction-scoped econ port (`packages/ai/src/econ/kysely-econ-ledger.ts`). Every other module (packages/ai's
 * router, intake voice / chat accounting, commerce, the curator) goes through it.
 */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const OWNER = 'packages/ai/src/econ/kysely-econ-ledger.ts';
const WRITE =
  /(insertInto|updateTable|deleteFrom)\(\s*['"]econ\.(call_budget|ai_usage_ledger)['"]|(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+econ\.(call_budget|ai_usage_ledger)/i;

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === 'test') continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (path.endsWith('.ts')) out.push(path);
  }
  return out;
}

describe('[CARRY-A4] one econ port', () => {
  it('no source file outside the econ port writes econ.call_budget / econ.ai_usage_ledger', () => {
    const offenders = [...sources(join(ROOT, 'apps')), ...sources(join(ROOT, 'packages'))]
      .map((p) => relative(ROOT, p).split('\\').join('/'))
      .filter((p) => p !== OWNER && !p.startsWith('packages/db/src/generated/'))
      .filter((p) => WRITE.test(readFileSync(join(ROOT, p), 'utf8')));
    expect(offenders).toEqual([]);
    expect(WRITE.test(readFileSync(join(ROOT, OWNER), 'utf8'))).toBe(true);
  });
});
