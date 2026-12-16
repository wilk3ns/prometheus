import type { Profile } from './matrix.mjs';

export function renderCaddyfile(options?: {
  profile?: Profile;
  countryHeader?: string;
  blobOrigin?: string;
  voiceRegion?: string;
  /** ADR-S-T8-04: the directory the production edge renders `/runtime-config.js` into (default: each origin's own root). */
  runtimeConfigRoot?: string;
  hashes?: { 'script-src': string[]; 'style-src': string[] };
}): string;
