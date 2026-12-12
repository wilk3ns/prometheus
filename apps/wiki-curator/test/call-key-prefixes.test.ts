import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [T6-M-C2b][review C1 M-1][ENG-T6 M-C2b DDL ruling] `econ.wiki_spend_gate()` sums the 24-hour reservations of every `econ.call_budget` row whose key starts
 * with `baseline:` or `verify:`. That is the Wiki's spend ONLY if no other subsystem mints a call key with either prefix. This test reads every non-test source file
 * of the repository and fails when a key literal starting with one of them appears anywhere but in the Wiki curator's workflows (the one place that mints them).
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const OWNER = join('apps', 'wiki-curator', 'src', 'curator', 'workflows.ts');
const SKIP = new Set(['node_modules', 'dist', 'test', 'tests', '.turbo', 'generated', 'cassettes']);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(?:ts|mts|mjs|cjs)$/.test(name) && !name.endsWith('.d.ts') ? [path] : [];
  });
}

// a string or template literal that BEGINS with the prefix (`baseline:...`, "verify:..."), not a word that merely contains it
const KEY_LITERAL = /[`'"](?:baseline|verify):/;

describe('[T6-M-C2b][M-1] no other subsystem mints a call key with a Wiki spend-gate prefix', () => {
  const files = ['apps', 'packages'].flatMap((top) => sources(join(ROOT, top)));

  it('scans a real tree (the control: the curator workflows ARE found minting both prefixes)', () => {
    expect(files.length).toBeGreaterThan(100);
    const owner = readFileSync(join(ROOT, OWNER), 'utf8');
    expect(owner).toMatch(/`verify:/);
    expect(owner).toMatch(/`baseline:/);
  });

  it('only the Wiki curator workflows mint `baseline:` / `verify:` keys', () => {
    const offenders = files
      .filter((f) => KEY_LITERAL.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f).split(sep).join('/'))
      .filter((f) => f !== OWNER.split(sep).join('/'));
    expect(offenders).toEqual([]);
  });
});
