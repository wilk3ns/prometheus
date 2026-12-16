import type { EdgeContext, EdgeContextPort } from '@prometheus/infra-ports';

/**
 * The EdgeContextPort of the stack's own edge (ADR-S-T8-07). The edge strips every inbound `cf-*`, `x-forwarded-*` and test-hook header (the dev prefix) unless the peer is a trusted proxy, then writes exactly two
 * headers of its own, and this adapter reads ONLY those two: `x-prom-client-ip` and `x-prom-country` (ISO alpha-2; absent when the country is unknown, which `nonEuGate` already accepts). A request that
 * reached the core without passing the edge could forge both, so the core is never published: only the edge is.
 */
const COUNTRY = /^[A-Z]{2}$/;

export const EDGE_CLIENT_IP_HEADER = 'x-prom-client-ip';
export const EDGE_COUNTRY_HEADER = 'x-prom-country';

export class CaddyEdgeContext implements EdgeContextPort {
  read(header: (name: string) => string | undefined): EdgeContext {
    const country = header(EDGE_COUNTRY_HEADER)?.trim().toUpperCase();
    const ip = header(EDGE_CLIENT_IP_HEADER)?.trim();
    return {
      ipCountry:
        country !== undefined && COUNTRY.test(country) && country !== 'XX' && country !== 'T1'
          ? country
          : undefined,
      clientIp: ip === undefined || ip === '' ? undefined : ip.slice(0, 64),
      asn: undefined,
      vpnDetected: false,
    };
  }
}
