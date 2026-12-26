import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { assertCassettesIntact, cassetteDifferences, cassetteList } from '../cli/cassettes.js';
import { type SelfhostError } from '../cli/errors.js';
import { CASSETTES_DIR, CASSETTES_LIST } from '../cli/layout.js';

/** [A1 H-1] CASSETTE_HASH_MISMATCH: a rehearsal plays exactly the reviewed recordings. Each rule has its failing control. */
const made: string[] = [];
const scratch = (): { dir: string; list: string } => {
  const root = mkdtempSync(join(tmpdir(), 'prometheus-probe-p5d-cass-'));
  made.push(root);
  const dir = join(root, 'cassettes');
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'a.json'), '{"a":1}');
  writeFileSync(join(dir, 'sub', 'b.json'), '{"b":2}');
  const list = join(root, 'cassettes.sha256');
  writeFileSync(list, cassetteList(dir));
  return { dir, list };
};
afterAll(() => {
  for (const root of made) rmSync(root, { recursive: true, force: true });
});
const refusal = (fn: () => void): SelfhostError => {
  try {
    fn();
  } catch (error) {
    return error as SelfhostError;
  }
  throw new Error('expected a refusal');
};

describe('[A1 H-1] cassette hash list', () => {
  it('CONTROL: the untouched directory passes', () => {
    const { dir, list } = scratch();
    expect(() => assertCassettesIntact(dir, list)).not.toThrow();
  });

  it.each([
    ['a changed file', (dir: string) => writeFileSync(join(dir, 'a.json'), '{"a":2}'), 'changed: a.json'],
    ['an added file', (dir: string) => writeFileSync(join(dir, 'sub', 'c.json'), '{}'), 'added: sub/c.json'],
    ['a removed file', (dir: string) => rmSync(join(dir, 'sub', 'b.json')), 'missing: sub/b.json'],
  ])('%s is refused with CASSETTE_HASH_MISMATCH (exit 5) and names the file', (_label, tamper, line) => {
    const { dir, list } = scratch();
    tamper(dir);
    const error = refusal(() => assertCassettesIntact(dir, list));
    expect(error.code).toBe('CASSETTE_HASH_MISMATCH');
    expect(error.status).toBe(5);
    expect(error.details).toEqual([line]);
  });

  it('a missing or unreadable list is refused too', () => {
    const { dir, list } = scratch();
    rmSync(list);
    expect(refusal(() => assertCassettesIntact(dir, list)).code).toBe('CASSETTE_HASH_MISMATCH');
    writeFileSync(list, 'not a list\n');
    expect(refusal(() => assertCassettesIntact(dir, list)).code).toBe('CASSETTE_HASH_MISMATCH');
  });

  it('the committed list matches the committed cassettes (no drift in the repository)', () => {
    expect(cassetteDifferences(readFileSync(CASSETTES_LIST, 'utf8'), CASSETTES_DIR)).toEqual([]);
  });
});
