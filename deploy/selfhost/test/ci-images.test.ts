import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** [ENG-T8 P8b] the CI job tags the built images with exactly the names the smoke's `smoke.env` starts; a renamed probe tag would otherwise fail only on GitHub. */
const read = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const named = (env: string): string[] =>
  [...env.matchAll(/^PROMETHEUS_[A-Z_]+_IMAGE=(\S+)$/gm)].map((m) => m[1] ?? '').sort();
const tagged = (ci: string): string[] =>
  [...ci.matchAll(/docker tag \S+ (prometheus-probe-\S+)/g)].map((m) => m[1] ?? '').sort();

describe('[ENG-T8 P8b] ci.yml tags the images smoke.env names', () => {
  const env = read('../smoke.env');
  const ci = read('../../../.github/workflows/ci.yml');
  it('the eight tags are the eight names', () => {
    expect(named(env)).toHaveLength(8);
    expect(tagged(ci)).toEqual(named(env));
  });
  it('CONTROL: a tag that differs is seen', () => {
    expect(tagged(ci.replace(/core:p[0-9a-z]+$/m, 'core:other'))).not.toEqual(named(env));
  });
});
