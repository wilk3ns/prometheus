export type Profile = 'local' | 'prod';
export type OriginKey = 'public' | 'pay' | 'app' | 'ops';

export interface ApiRule {
  upstream: 'core' | 'ops-api';
  exact?: string[];
  prefix?: string[];
  exceptExact?: string[];
  exceptPrefix?: string[];
}

export interface OriginEntry {
  label: string;
  subdomain: string;
  root: string;
  spa: boolean;
  hashes: boolean;
  referrerPolicy: string;
  permissionsPolicy: string;
  htmlCache: string;
  robots: boolean;
  api: ApiRule[];
  ssr?: { prefix: string[] };
  shell?: { match: string; file: string; assets: string[] };
  immutableAssets: string[];
  entry?: boolean;
}

/** ADR-S-T8-04: the runtime config path every origin serves, and its Cache-Control. */
export const RUNTIME_CONFIG: { readonly path: '/runtime-config.js'; readonly cacheControl: 'no-store' };

export interface InlineHashes {
  'script-src': string[];
  'style-src': string[];
}

export const ORIGIN_KEYS: readonly OriginKey[];
export const DOMAIN: Record<Profile, string>;
export const INLINE_HASHES_FILE: URL;
export const MATRIX: Record<OriginKey, OriginEntry>;
/** The local profile's MinIO upload origin carried by the local app. CSP (never by prod). */
export const LOCAL_BLOB_ORIGIN: string;
export const VOICE_CONNECT: Readonly<Record<'GLOBAL' | 'EU', string[]>>;
export const LOG_REDACT: { pattern: string; replacement: string };
export function readInlineHashes(): InlineHashes;
export function permissionsPolicyFor(origin: OriginKey, profile: Profile): string;
export const PAYMENT_DELEGATES: string[];
export function cspFor(
  origin: OriginKey,
  profile: Profile,
  opts?: { blobOrigin?: string; voiceRegion?: string; hashes?: InlineHashes },
): string;
export function commonHeaders(profile: Profile): Record<string, string>;
export function hostOf(origin: OriginKey, profile: Profile): string;
export const ENTRY: {
  path: string;
  default: 'az';
  countryToLocale: Record<string, 'az'>;
  ruCountries: string[];
  fallback: 'en';
  acceptLanguage: string[];
};
export const COUNTRY_HEADER: { local: string };
export function entryLocale(request: {
  country?: string | null;
  acceptLanguage?: string | null;
}): 'az' | 'ru' | 'en';
