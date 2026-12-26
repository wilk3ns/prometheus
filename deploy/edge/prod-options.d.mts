import type { ProdOptions } from './render-caddyfile.mjs';
export const LISTEN: { readonly https: 8443; readonly http: 8080; readonly health: 2020 };
export function resolveProdOptions(input: Partial<ProdOptions>): unknown;
