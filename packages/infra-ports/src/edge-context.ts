/**
 * EdgeContextPort (ENG-T4 §1): what the trusted edge (Cloudflare in prod, deterministic test headers locally) says
 * about the request, kept as checkout location evidence (GR-TAX-023) and for telemetry, never as a condition of payment
 * (founder directive 2026-12-17). Only headers set by the trusted proxy are read; a client can never choose its own
 * country in production.
 */
export interface EdgeContext {
  /** ISO 3166-1 alpha-2 country of the client IP, when known; `T1` is Tor (with `vpnDetected`), not a country. */
  readonly ipCountry: string | undefined;
  readonly clientIp: string | undefined;
  readonly asn: number | undefined;
  readonly vpnDetected: boolean;
}

export interface EdgeContextPort {
  /** `header(name)` reads a request header (lower-case name). */
  read(header: (name: string) => string | undefined): EdgeContext;
}
