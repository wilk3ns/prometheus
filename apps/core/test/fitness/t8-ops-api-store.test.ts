import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [ENG-T8 P8b][ADR-S-T8-06] the back office holds NO handle on the object store that can list, write or delete: nothing reachable from either ops-api entry builds a full S3 adapter or an S3 client.
 * The one adapter it composes is the one-method reader. Static, over the relative imports of the core (the packages are bounded by their own exports).
 */
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const FULL_HANDLES = /\b(S3VaultBlobStore|S3BlobStoreAdapter|S3BlobEraserAdapter|S3Client|buildS3Client)\b/;

/** Every file reachable from `entry` through relative VALUE imports (`import type` carries no handle). */
function reachable(entry: string): string[] {
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/^(import|export)\s+(?!type\b)[^;]*?from\s+'(\.[^']+)';/gms)) {
      const target = join(dirname(file), (match[2] ?? '').replace(/\.js$/, '.ts'));
      if (existsSync(target)) walk(target);
    }
  };
  walk(join(SRC, entry));
  return [...seen];
}

const offenders = (entry: string): string[] =>
  reachable(entry)
    .filter((file) => FULL_HANDLES.test(readFileSync(file, 'utf8')))
    .map((file) => file.slice(SRC.length + 1).replaceAll('\\', '/'));

describe('[ENG-T8 P8b] the ops-api holds no list, write or delete handle of the object store', () => {
  for (const entry of ['ops-server-prod.ts', 'ops-server.ts'])
    it(`${entry} reaches no full S3 adapter, and reaches the read-only reader`, () => {
      expect(offenders(entry)).toEqual([]);
      expect(reachable(entry).some((f) => readFileSync(f, 'utf8').includes('new S3VaultBlobReader('))).toBe(
        true,
      );
    });

  it('CONTROL: the core entries DO reach a full adapter, so the walk can see one', () => {
    expect(offenders('server-prod.ts')).toContain('composition/prod.ts');
  });
});
