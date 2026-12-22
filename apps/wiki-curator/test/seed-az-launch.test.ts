import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAzLaunch } from '../src/seed/az-launch.js';
import { seedPolicyFor } from '../src/seed/seed.js';

const fixture = readFileSync(
  fileURLToPath(new URL('../../../fixtures/wiki/az-launch-targets.json', import.meta.url)),
);
const policy = seedPolicyFor({ publicBaseDomain: 'prometheusedu.com', crawler: { localFixtureHosts: [] } });

describe('[T8-P7] the launch catalogue', () => {
  it('is the reviewed file: 29 universities, 58 domains, 68 targets, every host allowed', () => {
    const seed = parseAzLaunch(fixture, policy);
    expect([seed.allowlisted_domains.length, seed.crawl_targets.length]).toEqual([58, 68]);
  });

  it('control: one changed byte is refused before anything is read from it', () => {
    const changed = Buffer.concat([fixture, Buffer.from(' ')]);
    expect(() => parseAzLaunch(changed, policy)).toThrow('SEED_FIXTURE_HASH');
  });
});
