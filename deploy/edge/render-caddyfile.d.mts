import type { Profile } from './matrix.mjs';

export function renderCaddyfile(options?: {
  profile?: Profile;
  blobOrigin?: string;
  hashes?: { 'script-src': string[]; 'style-src': string[] };
}): string;
