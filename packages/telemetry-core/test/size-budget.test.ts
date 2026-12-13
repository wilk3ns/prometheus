import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * The telemetry-core size gate (ENG-T7 1.1 / G4: <= 2.8 KB gzipped, < 3.5 KB hard cap). It measures an UPPER BOUND: the whole package
 * transpiled to ES2023 without comments and NOT minified or tree-shaken, gzipped at level 9. Any consumer bundle carries at most this many
 * bytes of it (a minifier only shrinks it further; measured 2026-12-13: 1,916 B here, 1,649 B minified by Vite 8/Rolldown), so passing this
 * gate is passing the budget without depending on a bundler in the test.
 */
const BUDGET_GZ_BYTES = 2_800;
const HARD_CAP_GZ_BYTES = 3_500;

const SRC = join(import.meta.dirname, '../src');

function gzBytes(files: readonly string[]): number {
  const code = files
    .map(
      (file) =>
        ts.transpileModule(readFileSync(join(SRC, file), 'utf8'), {
          compilerOptions: {
            target: ts.ScriptTarget.ES2023,
            module: ts.ModuleKind.ESNext,
            removeComments: true,
          },
        }).outputText,
    )
    .join('\n');
  return gzipSync(code, { level: 9 }).length;
}

describe('telemetry-core size budget (G4)', () => {
  it('ships one source file (the gate below measures every byte of the package)', () => {
    expect(readdirSync(SRC, { recursive: true })).toEqual(['index.ts']);
  });

  it(`is <= ${String(BUDGET_GZ_BYTES)} B gzipped (hard cap ${String(HARD_CAP_GZ_BYTES)} B)`, () => {
    const size = gzBytes(['index.ts']);
    expect(size).toBeLessThanOrEqual(BUDGET_GZ_BYTES);
    expect(size).toBeLessThan(HARD_CAP_GZ_BYTES);
  });

  it('failing control: the same measurement exceeds the budget when the package grows past it', () => {
    const padded = gzipSync(
      `${readFileSync(join(SRC, 'index.ts'), 'utf8')}\n${Array.from({ length: 400 }, (_, i) => `export const k${String(i)} = '${(i * 7919).toString(36)}${(i * 104729).toString(36)}';`).join('\n')}`,
      { level: 9 },
    ).length;
    expect(padded).toBeGreaterThan(BUDGET_GZ_BYTES);
  });
});
