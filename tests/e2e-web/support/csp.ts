import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The CSP the probe servers send (ADR-S-T7-09, ENG-T7 1.1). Production headers come from the edge matrix (M-D1); these are the same
 * self-only policies with no vendor origin, which is what every skeleton surface must already satisfy.
 */
const BASE = [
  "default-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
];

interface InlineHashes {
  readonly 'script-src': readonly string[];
  readonly 'style-src': readonly string[];
}

const pinned = (): InlineHashes =>
  JSON.parse(
    readFileSync(join(import.meta.dirname, '../../../apps/web-public/csp/inline-hashes.json'), 'utf8'),
  ) as InlineHashes;

export type CspProfile = 'strict' | 'astro-hashed';

/** `strict`: app./ops. (Vite emits no inline content). `astro-hashed`: public and pay., plus the pinned Astro island hashes (P-2). */
export function csp(profile: CspProfile): string {
  const hashes: InlineHashes = profile === 'astro-hashed' ? pinned() : { 'script-src': [], 'style-src': [] };
  return [
    ...BASE,
    ["script-src 'self'", ...hashes['script-src']].join(' '),
    ["style-src 'self'", ...hashes['style-src']].join(' '),
  ].join('; ');
}
