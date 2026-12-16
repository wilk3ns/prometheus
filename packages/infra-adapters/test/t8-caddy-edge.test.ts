import { describe, expect, it } from 'vitest';
import { CaddyEdgeContext } from '@prometheus/infra-adapters/caddy';

/**
 * [ADR-S-T8-07] The core reads ONLY the two headers the stack's own edge writes. Every provider header (cf-*, x-forwarded-*, x-real-ip) is ignored: a request that bypassed the edge cannot forge the country
 * or the client address through them. XX and T1 (unknown, Tor) are no country.
 */
const read = (headers: Record<string, string>) =>
  new CaddyEdgeContext().read((name) => headers[name.toLowerCase()]);

describe('[ADR-S-T8-07] CaddyEdgeContext', () => {
  it('reads the client address and the ISO country from the two edge headers', () => {
    expect(read({ 'x-prom-client-ip': ' 203.0.113.9 ', 'x-prom-country': 'az' })).toEqual({
      ipCountry: 'AZ',
      clientIp: '203.0.113.9',
      asn: undefined,
      vpnDetected: false,
    });
  });

  it('an absent, unknown or malformed country is no country; an empty address is no address', () => {
    for (const country of ['', 'XX', 'T1', 'AZE', '1Z', 'a'])
      expect(read({ 'x-prom-country': country }).ipCountry, country).toBeUndefined();
    expect(read({}).ipCountry).toBeUndefined();
    expect(read({ 'x-prom-client-ip': '  ' }).clientIp).toBeUndefined();
  });

  it('CONTROL: provider headers are ignored, and an oversize address is cut', () => {
    const forged = read({
      'cf-ipcountry': 'DE',
      'cf-connecting-ip': '198.51.100.1',
      'x-forwarded-for': '198.51.100.2',
      'x-real-ip': '198.51.100.3',
    });
    expect(forged.ipCountry).toBeUndefined();
    expect(forged.clientIp).toBeUndefined();
    expect(read({ 'x-prom-client-ip': 'a'.repeat(200) }).clientIp).toHaveLength(64);
  });
});
