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
 * The value of the FIRST attribute named `name` in an element's raw attribute text, as the HTML tokenizer reads it (R3b c2 NIT-A): a
 * name is followed by an optional `=` and a double-quoted, single-quoted or unquoted value; a later duplicate is dropped by the browser,
 * so it is ignored here too; text inside another attribute's value (`data-x=" type=application/ld+json "`) is never an attribute.
 * `undefined` when the attribute is absent; `''` for a bare attribute.
 * @param {string} attrs @param {string} name @returns {string | undefined}
 */
export function firstAttribute(attrs, name) {
  const re = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const m of attrs.matchAll(re))
    if ((m[1] ?? '').toLowerCase() === name) return m[2] ?? m[3] ?? m[4] ?? '';
  return undefined;
}

/**
 * A JSON-LD block (the SEO wiki's schema.org data, T7 M-A2): `type="application/ld+json"` makes the element a data block, which the
 * browser never executes, so CSP `script-src` does not govern it and it needs no hash. Exactly this one type is exempt (read from the
 * element's first `type` attribute, ASCII case-insensitive, surrounding whitespace ignored, as the browser compares it); every other
 * inline <script> (a classic script, a module, an unknown type) must still hash to a pinned source.
 * @param {string} attrs
 */
export const isJsonLd = (attrs) =>
  firstAttribute(attrs, 'type')?.trim().toLowerCase() === 'application/ld+json';

/** @param {string} html @returns {{ 'script-src': string[], 'style-src': string[] }} the CSP hash source of every inline block */
export function inlineHashes(html) {
  const hashes = (/** @type {RegExp} */ re, /** @type {boolean} */ scripts) =>
    [...html.matchAll(re)]
      // an external script (a real first `src` attribute) has no inline body to hash; `src` text inside another value does not count
      .filter((m) => !(scripts && firstAttribute(m[1] ?? '', 'src') !== undefined))
      .filter((m) => !(scripts && isJsonLd(m[1] ?? '')))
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
