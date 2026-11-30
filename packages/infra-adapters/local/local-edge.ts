import type { EdgeContext, EdgeContextPort } from '@prometheus/infra-ports';

/**
 * LOCAL / TEST EdgeContextPort: deterministic edge facts from test headers (`x-test-ip-country`, `x-test-asn`,
 * `x-test-vpn`) plus the configured client-IP header. Never reachable from the prod composition (dependency-cruiser);
 * in production only Cloudflare's own headers count (`cloudflare/edge.ts`).
 */
const COUNTRY = /^[A-Z]{2}$/;

export class LocalEdgeContext implements EdgeContextPort {
  constructor(private readonly clientIpHeader: string = 'cf-connecting-ip') {}

  read(header: (name: string) => string | undefined): EdgeContext {
    const country = header('x-test-ip-country')?.trim().toUpperCase();
    const asn = Number(header('x-test-asn'));
    const ip = header(this.clientIpHeader)?.split(',')[0]?.trim();
    return {
      ipCountry: country !== undefined && COUNTRY.test(country) ? country : undefined,
      clientIp: ip === undefined || ip === '' ? undefined : ip.slice(0, 64),
      asn: Number.isInteger(asn) && asn > 0 ? asn : undefined,
      vpnDetected: header('x-test-vpn') === '1',
    };
  }
}
