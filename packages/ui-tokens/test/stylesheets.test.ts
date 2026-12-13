import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// paths, not `new URL(…, import.meta.url)`: happy-dom replaces the global URL class in this project
const read = (path: string): string => readFileSync(join(import.meta.dirname, path), 'utf8');

const declared = new Set(
  [...read('../src/vendor/tokens.css').matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]),
);

describe('ui-tokens stylesheets', () => {
  it('reference only custom properties that the vendored brand tokens declare', () => {
    for (const file of readdirSync(join(import.meta.dirname, '../src/css'))) {
      const used = [...read(`../src/css/${file}`).matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]);
      for (const name of used) expect(declared, `${file} uses ${name}`).toContain(name);
    }
  });

  it('declare the cascade layers once, in the ADR-S-T7-05 order, before any import', () => {
    const index = read('../src/css/index.css')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .trim();
    expect(index.startsWith('@layer reset, tokens, base, components, utilities;')).toBe(true);
  });

  it('self-host the four brand faces in the latin, latin-ext and cyrillic subsets only', () => {
    const fonts = read('../src/css/fonts.css');
    const families = new Set([...fonts.matchAll(/font-family: '([^']+)'/g)].map((m) => m[1]));
    expect([...families].sort()).toEqual(['Inter', 'JetBrains Mono', 'Plus Jakarta Sans', 'Source Serif 4']);
    const subsets = new Set(
      [
        ...fonts.matchAll(
          /files\/[a-z0-9-]+?-(latin-ext|latin|cyrillic-ext|cyrillic|greek|vietnamese)-wght/g,
        ),
      ].map((m) => m[1]),
    );
    expect([...subsets].sort()).toEqual(['cyrillic', 'latin', 'latin-ext']);
    expect(fonts).not.toMatch(/https?:/);
  });
});
