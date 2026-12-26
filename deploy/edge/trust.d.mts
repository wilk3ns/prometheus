export const CLOUDFLARE_RANGES: {
  readonly pinnedOn: string;
  readonly v4: readonly string[];
  readonly v6: readonly string[];
};
export const DEFAULT_TRUSTED_PROXIES: readonly string[];
export function parseCidr(raw: string): string;
export function parseCidrList(value: string): string[];
export function trustedProxiesFor(input: {
  mode: 'localhost' | 'acme' | 'cloudflare';
  profile: 'self-hosted' | 'azure';
  value: string | undefined;
}): string[];
