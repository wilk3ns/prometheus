import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CORE_SRC = fileURLToPath(new URL('../src', import.meta.url));
// the wiki curator is the single serializable writer outside apps/core's request path (ENG-T3); it keeps its helper
const ALLOWED = new Set(['modules/wiki-curator']);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}

/** [T4-G5] Every transaction in apps/core goes through `runTx` (ENG-T4 §4.1: one lock hierarchy, one prelude). */
describe('[T4-G5] runTx is the only way to open a transaction in apps/core', () => {
  const files = sources(CORE_SRC).filter((f) => {
    const rel = relative(CORE_SRC, f).split(sep).join('/');
    return ![...ALLOWED].some((a) => rel.startsWith(a));
  });

  it('finds the sources it is meant to police', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it.each([
    ['.transaction()', /\.transaction\s*\(/],
    ['.startTransaction()', /\.startTransaction\s*\(/],
    ['withSerializable', /\bwithSerializable\b/],
    ['pool.connect()', /\.connect\s*\(\s*\)/],
    ['a raw BEGIN', /['"`]\s*BEGIN\b/i],
  ])('no source uses %s', (_name, pattern) => {
    const offenders = files.filter((f) => pattern.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => relative(CORE_SRC, f))).toEqual([]);
  });

  it('the patterns do catch a violation (control)', () => {
    expect(/\.startTransaction\s*\(/.test('const trx = await db.startTransaction().execute();')).toBe(true);
    expect(/\.transaction\s*\(/.test('db.transaction().execute(fn)')).toBe(true);
  });
});
