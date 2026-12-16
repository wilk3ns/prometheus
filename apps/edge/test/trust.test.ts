import { describe, expect, it } from 'vitest';
import { EdgeConfigError } from '@prometheus/edge-render/errors.mjs';
import {
  CLOUDFLARE_RANGES,
  DEFAULT_TRUSTED_PROXIES,
  parseCidr,
  parseCidrList,
  trustedProxiesFor,
} from '@prometheus/edge-render/trust.mjs';

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error instanceof EdgeConfigError ? error.code : 'OTHER';
  }
};

describe('[GEO-AZURE ruling, image contract] the trusted proxy ranges', () => {
  it("the default is Cloudflare's published list, pinned with its date (a refresh is a reviewed diff)", () => {
    expect(CLOUDFLARE_RANGES.pinnedOn).toBe('2026-12-16');
    expect(CLOUDFLARE_RANGES.v4).toHaveLength(15);
    expect(CLOUDFLARE_RANGES.v6).toHaveLength(7);
    expect(DEFAULT_TRUSTED_PROXIES).toEqual([...CLOUDFLARE_RANGES.v4, ...CLOUDFLARE_RANGES.v6]);
    expect(CLOUDFLARE_RANGES.v4).toContain('173.245.48.0/20');
    expect(CLOUDFLARE_RANGES.v6).toContain('2400:cb00::/32');
  });

  it('0.0.0.0/0 and ::/0 are refused, in every spelling of the prefix and inside a longer list', () => {
    for (const entry of ['0.0.0.0/0', '::/0', '1.2.3.4/0', '0::/0', ' 0.0.0.0/0 '])
      expect(
        code(() => parseCidr(entry)),
        entry,
      ).toBe('EDGE_TRUSTED_PROXY_ALL');
    expect(code(() => parseCidrList('10.0.0.0/8, ::/0'))).toBe('EDGE_TRUSTED_PROXY_ALL');
    // controls: a /1 and a host address are legal (the refusal is the prefix 0, not the shape)
    expect(parseCidr('128.0.0.0/1')).toBe('128.0.0.0/1');
    expect(parseCidr('10.1.2.3')).toBe('10.1.2.3');
  });

  it('a malformed entry or an out-of-range prefix is refused', () => {
    for (const entry of [
      '',
      'nonsense',
      '10.0.0.0/33',
      '::1/129',
      '10.0.0.0/abc',
      '10.0.0.256/8',
      '10.0.0.0/8; reload',
    ])
      expect(
        code(() => parseCidr(entry)),
        entry,
      ).toBe('EDGE_TRUSTED_PROXY_INVALID');
    expect(code(() => parseCidrList('  , '))).toBe('EDGE_TRUSTED_PROXY_INVALID');
  });

  it('only cloudflare mode trusts a proxy; a value in any other mode is refused, not ignored', () => {
    for (const mode of ['localhost', 'acme'] as const) {
      expect(trustedProxiesFor({ mode, profile: 'self-hosted', value: undefined })).toEqual([]);
      expect(trustedProxiesFor({ mode, profile: 'azure', value: '' })).toEqual([]);
      expect(code(() => trustedProxiesFor({ mode, profile: 'azure', value: '10.0.0.0/8' }))).toBe(
        'EDGE_TRUSTED_PROXY_MODE',
      );
    }
    expect(trustedProxiesFor({ mode: 'cloudflare', profile: 'self-hosted', value: undefined })).toEqual([
      ...DEFAULT_TRUSTED_PROXIES,
    ]);
  });

  it('a non-default list is legal only on the azure profile; the default list is legal anywhere', () => {
    const custom = '10.20.0.0/16,fd00:1::/48';
    expect(code(() => trustedProxiesFor({ mode: 'cloudflare', profile: 'self-hosted', value: custom }))).toBe(
      'EDGE_TRUSTED_PROXY_NON_DEFAULT',
    );
    expect(trustedProxiesFor({ mode: 'cloudflare', profile: 'azure', value: custom })).toEqual([
      '10.20.0.0/16',
      'fd00:1::/48',
    ]);
    const spelledDefault = DEFAULT_TRUSTED_PROXIES.join(' ');
    expect(trustedProxiesFor({ mode: 'cloudflare', profile: 'self-hosted', value: spelledDefault })).toEqual([
      ...DEFAULT_TRUSTED_PROXIES,
    ]);
    // a SUBSET of the default is a different list
    expect(
      code(() =>
        trustedProxiesFor({
          mode: 'cloudflare',
          profile: 'self-hosted',
          value: CLOUDFLARE_RANGES.v4.join(','),
        }),
      ),
    ).toBe('EDGE_TRUSTED_PROXY_NON_DEFAULT');
    // and azure still refuses the whole internet
    expect(code(() => trustedProxiesFor({ mode: 'cloudflare', profile: 'azure', value: '0.0.0.0/0' }))).toBe(
      'EDGE_TRUSTED_PROXY_ALL',
    );
  });
});
