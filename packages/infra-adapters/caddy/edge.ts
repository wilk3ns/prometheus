import { EDGE_CLIENT_IP_HEADER, EDGE_COUNTRY_HEADER } from '@prometheus/contracts';
import type { EdgeContext, EdgeContextPort } from '@prometheus/infra-ports';

/**
 * The EdgeContextPort of the stack's own edge (ADR-S-T8-07). The edge strips every inbound `cf-*`, `x-forwarded-*` and test-hook header (the dev prefix) unless the peer is a trusted proxy, then writes exactly two
 * headers of its own, and this adapter reads ONLY those two: `x-prom-client-ip` and `x-prom-country` (ISO alpha-2, or `T1` for Tor; absent when the country is unknown). A request that
 * reached the core without passing the edge could forge both, so the core is never published: only the edge is.
 */
const COUNTRY = /^[A-Z]{2}$/;
/** Cloudflare's "unknown" and "Tor" pseudo countries. `XX` is no country; `T1` is passed through, because `nonEuGate` rejects it (a Tor checkout is not accepted for want of a country). */
const UNKNOWN = 'XX';
const TOR = 'T1';

export class CaddyEdgeContext implements EdgeContextPort {
  read(header: (name: string) => string | undefined): EdgeContext {
    const country = header(EDGE_COUNTRY_HEADER)?.trim().toUpperCase();
    const ip = header(EDGE_CLIENT_IP_HEADER)?.trim();
    const tor = country === TOR;
    return {
      ipCountry:
        country !== undefined && (tor || (COUNTRY.test(country) && country !== UNKNOWN))
          ? country
          : undefined,
      clientIp: ip === undefined || ip === '' ? undefined : ip.slice(0, 64),
      asn: undefined,
      // Tor is the one anonymiser the edge reports (Cloudflare `T1`); no other VPN or proxy detector is wired (security/01 4.3 MaxMind: P11)
      vpnDetected: tor,
    };
  }
}
