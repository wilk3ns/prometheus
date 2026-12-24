import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { copySha256, copyText, renderCopy } from '../src/index.js';
import { COPY_U1 } from '../src/generated/copy-u1.generated.js';
import { copyString, isCopyKey, LOCALES, renderCopyString, type CopyKey } from '../src/strings.js';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../src');

/** Every module specifier reachable from `entry` through relative imports/exports (static graph). */
function importGraph(entry: string, seen = new Map<string, string[]>()): Map<string, string[]> {
  if (seen.has(entry)) return seen;
  const source = readFileSync(entry, 'utf8');
  const specs = [...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '');
  seen.set(entry, specs);
  for (const spec of specs.filter((s) => s.startsWith('.'))) {
    importGraph(resolve(dirname(entry), spec.replace(/\.js$/, '.ts')), seen);
  }
  return seen;
}

describe('[T7-U1] @prometheus/copy/strings and /document-reasons: browser-safe entries', () => {
  it('their transitive import graph has no node: built-in and no bare package (kernel included)', () => {
    for (const entry of ['strings.ts', 'document-reasons.ts']) {
      const graph = importGraph(resolve(SRC, entry));
      const specs = [...graph.values()].flat();
      expect(graph.size).toBeGreaterThanOrEqual(2);
      expect(specs.filter((s) => !s.startsWith('.'))).toEqual([]);
    }
  });

  it('failing control: the server entry is NOT browser-safe (the walker sees its kernel import)', () => {
    const specs = [...importGraph(resolve(SRC, 'index.ts')).values()].flat();
    expect(specs).toContain('@prometheus/kernel');
  });

  it('serves the same verbatim bytes as the hash-checked server entry for all 138 keys x 3 locales', () => {
    const keys = Object.keys(COPY_U1.entries);
    expect(keys).toHaveLength(138);
    for (const key of keys) {
      expect(isCopyKey(key)).toBe(true);
      for (const locale of LOCALES) {
        expect(copyString(locale, key as CopyKey)).toBe(copyText(locale, key as CopyKey));
        expect(copySha256(locale, key as CopyKey)).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });

  it('renders placeholders identically to the server entry and rejects a mismatched variable set', () => {
    const key = Object.keys(COPY_U1.entries).find((k) =>
      /\{[a-z_]+\}/.test(copyString('en', k as CopyKey)),
    ) as CopyKey;
    const vars = Object.fromEntries(
      [...copyString('en', key).matchAll(/\{([a-z_]+)\}/g)].map((m) => [m[1] ?? '', '<x>']),
    );
    expect(renderCopyString('en', key, vars, { escape: 'html' })).toBe(
      renderCopy('en', key, vars, { escape: 'html' }),
    );
    expect(() => renderCopyString('en', key, {}, { escape: 'none' })).toThrow();
  });
});
