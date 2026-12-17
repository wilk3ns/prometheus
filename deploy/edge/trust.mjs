// Who the edge believes about the client (ADR-S-T8-07, GEO-AZURE ruling "Image contract"): the `cf-*` headers (client address and country) are read from a
// peer whose socket address is in the trusted-proxy ranges, and from nobody else. The ranges are an INPUT (`EDGE_TRUSTED_PROXY_CIDRS`) that defaults to
// Cloudflare's published ranges; a different list is legal only on the azure profile (behind Azure ingress the direct peer is the ingress, not Cloudflare), and
// a list that trusts everybody is never legal.
import { isIP } from 'node:net';
import { EdgeConfigError } from './errors.mjs';

/**
 * Cloudflare's published origin-facing ranges, copied from https://www.cloudflare.com/ips-v4 (230 bytes) and https://www.cloudflare.com/ips-v6 (104 bytes) on
 * 2026-12-16. They change rarely and a stale list fails closed (a new Cloudflare range is simply not trusted); `trust.test.ts` pins this copy, so a refresh is a reviewed diff.
 */
export const CLOUDFLARE_RANGES = Object.freeze({
  pinnedOn: '2026-12-16',
  v4: Object.freeze([
    '173.245.48.0/20',
    '103.21.244.0/22',
    '103.22.200.0/22',
    '103.31.4.0/22',
    '141.101.64.0/18',
    '108.162.192.0/18',
    '190.93.240.0/20',
    '188.114.96.0/20',
    '197.234.240.0/22',
    '198.41.128.0/17',
    '162.158.0.0/15',
    '104.16.0.0/13',
    '104.24.0.0/14',
    '172.64.0.0/13',
    '131.0.72.0/22',
  ]),
  v6: Object.freeze([
    '2400:cb00::/32',
    '2606:4700::/32',
    '2803:f800::/32',
    '2405:b500::/32',
    '2405:8100::/32',
    '2a06:98c0::/29',
    '2c0f:f248::/32',
  ]),
});

export const DEFAULT_TRUSTED_PROXIES = Object.freeze([...CLOUDFLARE_RANGES.v4, ...CLOUDFLARE_RANGES.v6]);

/**
 * One CIDR, validated: an address of its family and a prefix length in range. A prefix of 0 trusts the whole internet and is refused outright.
 * @param {string} raw @returns {string} the canonical (trimmed) text
 */
export function parseCidr(raw) {
  const text = raw.trim();
  const slash = text.indexOf('/');
  const address = slash < 0 ? text : text.slice(0, slash);
  const family = isIP(address);
  const bits = family === 4 ? 32 : 128;
  const prefixText = slash < 0 ? String(bits) : text.slice(slash + 1);
  if (family === 0 || !/^\d{1,3}$/.test(prefixText))
    throw new EdgeConfigError(
      'EDGE_TRUSTED_PROXY_INVALID',
      'EDGE_TRUSTED_PROXY_CIDRS: an entry is not an address or a CIDR',
    );
  const prefix = Number(prefixText);
  if (prefix > bits)
    throw new EdgeConfigError(
      'EDGE_TRUSTED_PROXY_INVALID',
      'EDGE_TRUSTED_PROXY_CIDRS: a prefix is out of range',
    );
  if (prefix === 0)
    throw new EdgeConfigError(
      'EDGE_TRUSTED_PROXY_ALL',
      'EDGE_TRUSTED_PROXY_CIDRS: 0.0.0.0/0 and ::/0 trust every peer and are refused',
    );
  return text;
}

/** @param {string} value a comma- or space-separated list @returns {string[]} */
export function parseCidrList(value) {
  const entries = value.split(/[\s,]+/).filter((e) => e !== '');
  if (entries.length === 0)
    throw new EdgeConfigError('EDGE_TRUSTED_PROXY_INVALID', 'EDGE_TRUSTED_PROXY_CIDRS: the list is empty');
  return entries.map(parseCidr);
}

/**
 * The ranges whose `cf-*` headers the edge believes.
 *  - `localhost` and `acme` believe nobody: a value there is refused (it would be ignored, which is worse than an error).
 *  - `cloudflare` with no value: Cloudflare's ranges. With a value equal to them: the same. With any other value: only on the azure profile.
 * @param {{ mode: 'localhost' | 'acme' | 'cloudflare', profile: 'self-hosted' | 'azure', value: string | undefined }} input
 * @returns {string[]} empty when no peer is trusted
 */
export function trustedProxiesFor({ mode, profile, value }) {
  const given = value === undefined || value.trim() === '' ? undefined : value;
  if (mode !== 'cloudflare') {
    if (given !== undefined)
      throw new EdgeConfigError(
        'EDGE_TRUSTED_PROXY_MODE',
        `EDGE_TRUSTED_PROXY_CIDRS: only EDGE_MODE=cloudflare trusts a proxy (EDGE_MODE=${mode})`,
      );
    return [];
  }
  if (given === undefined) return [...DEFAULT_TRUSTED_PROXIES];
  const list = parseCidrList(given);
  const isDefault =
    list.length === DEFAULT_TRUSTED_PROXIES.length && DEFAULT_TRUSTED_PROXIES.every((r) => list.includes(r));
  if (!isDefault && profile !== 'azure')
    throw new EdgeConfigError(
      'EDGE_TRUSTED_PROXY_NON_DEFAULT',
      'EDGE_TRUSTED_PROXY_CIDRS: a list other than the Cloudflare ranges is legal only with INFRA_PROFILE=azure',
    );
  return list;
}
