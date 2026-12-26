import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** [ENG-T8 P17.3][ARCHITECT-P17-2-RULING] migration 0047 drops the definer of 0041 that ended an L0 holder: no code, no script and no test names it any more. */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
// in two parts, so that this file does not name it either
const DROPPED = ['terminate_ops', 'l0_holder'].join('_');
const SKIP =
  /^(node_modules|dist.*|\.turbo|\.astro|\.env.*|\.secrets|generated|coverage|test-results|playwright-report)$/;
const TEXT = /\.(ts|tsx|mts|mjs|cjs|js|json|sql|ya?ml|sh|tf|astro)$/;

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.test(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sources(path);
    else if (TEXT.test(entry.name)) yield path;
  }
}
const naming = (word: string): string[] =>
  ['apps', 'packages', 'scripts', 'deploy', 'tests'].flatMap((dir) =>
    [...sources(join(ROOT, dir))].filter((path) => readFileSync(path, 'utf8').includes(word)),
  );

describe('[ENG-T8 P17.3] the dropped definer of 0041', () => {
  it('is named by no source', () => {
    expect(naming(DROPPED)).toEqual([]);
  });

  it('CONTROL: the same search finds its successor where the core calls it', () => {
    expect(naming('terminate_ops_session').some((path) => path.includes('kysely-ops-lock-holders'))).toBe(
      true,
    );
  });
});
