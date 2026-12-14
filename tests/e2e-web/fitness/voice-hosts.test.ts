// ADR-S-T7-24: the production voice adapter maps the server's `voice_region` to FIXED hosts, and those hosts are exactly the ones the edge puts
// in the app. CSP for that region (deploy/edge/matrix.mjs VOICE_CONNECT). A host added on one side only fails here; a URL taken from the server
// fails the source check.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VOICE_CONNECT } from '../../../deploy/edge/matrix.mjs';

const source = readFileSync(
  new URL('../../../apps/web-app/src/adapters/prod/voice.ts', import.meta.url),
  'utf8',
);

function regionHosts(region: 'GLOBAL' | 'EU'): string[] {
  const block = new RegExp(`\\b${region}: \\{([^}]*)\\}`).exec(source)?.[1];
  if (block === undefined) throw new Error(`VOICE_HOSTS.${region} not found in the prod voice adapter`);
  return [...block.matchAll(/'(wss:\/\/[^']+)'/g)].map((m) => m[1] ?? '');
}

describe('prod voice hosts (ADR-S-T7-24)', () => {
  for (const region of ['GLOBAL', 'EU'] as const) {
    it(`${region}: every host the adapter connects to is in the app. CSP set of that region`, () => {
      const hosts = regionHosts(region);
      expect(hosts).toHaveLength(2);
      for (const host of hosts) expect(VOICE_CONNECT[region]).toContain(host);
    });
  }

  it('the regions do not share a host (an EU call never reaches the global hosts)', () => {
    const global = new Set(regionHosts('GLOBAL'));
    for (const host of regionHosts('EU')) expect(global.has(host)).toBe(false);
  });

  it('the SDK gets the mapped constants, never a value from the start response', () => {
    expect(source).toMatch(/origin: hosts\.origin,/);
    expect(source).toMatch(/livekitUrl: hosts\.livekitUrl,/);
    expect(source).not.toMatch(/(origin|livekitUrl): (started|response|options)\./);
  });
});
