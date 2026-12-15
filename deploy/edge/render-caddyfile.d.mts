import type { Profile } from './matrix.mjs';

export function renderCaddyfile(options?: {
  profile?: Profile;
  countryHeader?: string;
  blobOrigin?: string;
  voiceRegion?: string;
  hashes?: { 'script-src': string[]; 'style-src': string[] };
}): string;
