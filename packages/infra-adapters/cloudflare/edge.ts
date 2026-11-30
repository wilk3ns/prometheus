import type { EdgeContext, EdgeContextPort } from '@prometheus/infra-ports';

/**
 * PRODUCTION EdgeContextPort: reads ONLY the headers Cloudflare sets on proxied requests (the origin accepts traffic
 * from Cloudflare only, T8): `cf-ipcountry` (ISO alpha-2; `XX` unknown, `T1` Tor) and `cf-connecting-ip`.
 * [ASSUMPTION — T8] Cloudflare Free exposes no ASN / VPN signal as a request header: `asn` stays undefined and only
 * Tor exit traffic (`T1`) is flagged as anonymised. A Worker / transform rule adding ASN is a T8 decision.
 */
const COUNTRY = /^[A-Z]{2}$/;

export class CloudflareEdgeContext implements EdgeContextPort {
  read(header: (name: string) => string | undefined): EdgeContext {
    const country = header('cf-ipcountry')?.trim().toUpperCase();
    const ip = header('cf-connecting-ip')?.trim();
    return {
      ipCountry:
        country !== undefined && COUNTRY.test(country) && country !== 'XX' && country !== 'T1'
          ? country
          : undefined,
      clientIp: ip === undefined || ip === '' ? undefined : ip.slice(0, 64),
      asn: undefined,
      vpnDetected: country === 'T1',
    };
  }
}
