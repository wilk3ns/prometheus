// P-2 / ADR-S-T7-09: the edge sends `script-src 'self'` and `style-src 'self'` plus the sha256 sources listed in inline-hashes.json, never
// 'unsafe-inline'. Astro writes its island runtime, its hydration directives and one `astro-island{display:contents}` rule inline; their
// bytes are fixed per Astro version, so they are pinned here. After every build, each inline <script>/<style> in the emitted HTML must
// hash to a pinned source, or the build fails (an Astro bump changes a hash on purpose, never silently). The CSP matrix (M-D1) reads the
// same JSON, so the header and the build can never drift apart.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PINNED = new URL('./inline-hashes.json', import.meta.url);

/** @param {string} body */
export const cspHash = (body) => `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`;

/**
 * A JSON-LD block (the SEO wiki's schema.org data, T7 M-A2): `type="application/ld+json"` makes the element a data block, which the
 * browser never executes, so CSP `script-src` does not govern it and it needs no hash. Exactly this one type is exempt; every other
 * inline <script> (a classic script, a module, an unknown type) must still hash to a pinned source.
 */
const JSON_LD = /\stype\s*=\s*(["']?)application\/ld\+json\1(?=[\s>/]|$)/i;

/** @param {string} html @returns {{ 'script-src': string[], 'style-src': string[] }} the CSP hash source of every inline block */
export function inlineHashes(html) {
  const hashes = (/** @type {RegExp} */ re, /** @type {boolean} */ scripts) =>
    [...html.matchAll(re)]
      .filter((m) => !/\ssrc\s*=/i.test(m[1] ?? ''))
      .filter((m) => !(scripts && JSON_LD.test(m[1] ?? '')))
      .map((m) => cspHash(m[2] ?? ''));
  return {
    'script-src': hashes(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi, true),
    'style-src': hashes(/<style(\s[^>]*)?>([\s\S]*?)<\/style>/gi, false),
  };
}

/** @returns {{ 'script-src': string[], 'style-src': string[] }} the pinned sources (csp/inline-hashes.json) */
export const pinnedHashes = () => JSON.parse(readFileSync(PINNED, 'utf8'));

/**
 * Every inline block of one HTML document that does not hash to a pinned source, as `<directive> <hash>`: the build gate runs it on
 * each prerendered file, and the SSR wiki check (tests/e2e-web/specs/wiki) on each server-rendered response, which no build sees.
 * @param {string} html @param {{ 'script-src': readonly string[], 'style-src': readonly string[] }} pinned @returns {string[]}
 */
export function unpinnedInline(html, pinned) {
  const found = inlineHashes(html);
  return /** @type {const} */ (['script-src', 'style-src']).flatMap((directive) =>
    found[directive]
      .filter((hash) => !pinned[directive].includes(hash))
      .map((hash) => `${directive} ${hash}`),
  );
}

/** @param {string} dir @returns {string[]} */
const htmlFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? htmlFiles(join(dir, e.name)) : e.name.endsWith('.html') ? [join(dir, e.name)] : [],
  );

/** @returns {import('astro').AstroIntegration} */
export function cspInlineHashGate() {
  return {
    name: 'prometheus:csp-inline-hash-gate',
    hooks: {
      'astro:build:done': ({ dir, logger }) => {
        const pinned = pinnedHashes();
        const files = htmlFiles(fileURLToPath(dir));
        if (files.length === 0)
          throw new Error(`csp-inline-hash-gate: no HTML under ${fileURLToPath(dir)}: nothing was checked`);
        const unknown = files.flatMap((file) =>
          unpinnedInline(readFileSync(file, 'utf8'), pinned).map((entry) => `${entry} in ${file}`),
        );
        if (unknown.length > 0)
          throw new Error(
            `inline content without a pinned CSP hash (csp/inline-hashes.json, ADR-S-T7-09):\n${unknown.join('\n')}`,
          );
        logger.info(
          `${files.length} HTML file(s): every inline script and style hashes to a pinned CSP source`,
        );
      },
    },
  };
}
