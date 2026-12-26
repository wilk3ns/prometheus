/**
 * The two request headers the stack's own edge writes and the core and the ops-api read (ADR-S-T8-07, ARCHITECT-GEO-AZURE-RULING s2): the client address and the ISO alpha-2 country
 * (`T1` for Tor, absent when unknown). One definition for every party: the production configuration loaders (`CLIENT_IP_HEADER` must equal the first), the `CaddyEdgeContext` adapter that
 * reads them, and the edge's own renderer that writes them. Everything else a client sends under `x-prom-*` is stripped at the edge.
 */
export const EDGE_CLIENT_IP_HEADER = 'x-prom-client-ip';
export const EDGE_COUNTRY_HEADER = 'x-prom-country';
