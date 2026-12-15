// Types of csp/inline-hashes.mjs for its TypeScript importers (the SSR wiki spec in tests/e2e-web reuses the gate's own check).
import type { AstroIntegration } from 'astro';

export interface InlineHashes {
  readonly 'script-src': readonly string[];
  readonly 'style-src': readonly string[];
}

export function cspHash(body: string): string;
export function firstAttribute(attrs: string, name: string): string | undefined;
export function isJsonLd(attrs: string): boolean;
export function inlineHashes(html: string): { 'script-src': string[]; 'style-src': string[] };
export function pinnedHashes(): { 'script-src': string[]; 'style-src': string[] };
export function unpinnedInline(html: string, pinned: InlineHashes): string[];
export function cspInlineHashGate(): AstroIntegration;
