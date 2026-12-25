import type { OriginKey, Profile, Vendors } from './matrix.mjs';

export interface ProdOptions {
  /** The registrable domain (`prometheusedu.eu`, `prometheusedu.localhost`). */
  domain: string;
  mode: 'localhost' | 'acme' | 'cloudflare';
  /** The port clients see (default 443); redirects and the blob origin carry it when it is not 443. */
  publicPort?: number;
  /** The two headers the edge writes, from `@prometheus/contracts` (`EDGE_CLIENT_IP_HEADER`, `EDGE_COUNTRY_HEADER`). */
  headers: { clientIp: string; country: string };
  /** `https://<host>:<port>` of each upstream; TLS is verified against `upstreamCa`. */
  upstreams: { core: string; 'ops-api': string; ssr: string; blob: string };
  /** The static leaf certificate and key (`localhost`, `cloudflare`); absent for `acme`. */
  tls?: { cert: string; key: string };
  acmeEmail?: string;
  upstreamCa: string;
  trustedProxies?: readonly string[];
  vendors?: Partial<Vendors>;
  vendorMode: 'live' | 'rehearsal';
  voiceRegion?: 'GLOBAL' | 'EU';
  runtimeConfigRoot: string;
  uploadMaxBytes: number;
  /** What answers behind `blob.`: an S3 store signs the Host, an Azure account does not and wants its own. */
  blobStore: 's3' | 'azure-blob';
  roots: Record<OriginKey, string>;
}

export function renderCaddyfile(
  options?: {
    profile?: Profile;
    blobOrigin?: string;
    voiceRegion?: string;
    /** ADR-S-T8-04 (local profile): the directory `/runtime-config.js` is served from (default: each origin's own root). */
    runtimeConfigRoot?: string;
    hashes?: { 'script-src': string[]; 'style-src': string[] };
  } & Partial<ProdOptions>,
): string;
