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

/** @param {string} html @returns {{ 'script-src': string[], 'style-src': string[] }} the CSP hash source of every inline block */
export function inlineHashes(html) {
  const hashes = (/** @type {RegExp} */ re) =>
    [...html.matchAll(re)].filter((m) => !/\ssrc\s*=/i.test(m[1] ?? '')).map((m) => cspHash(m[2] ?? ''));
  return {
    'script-src': hashes(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi),
    'style-src': hashes(/<style(\s[^>]*)?>([\s\S]*?)<\/style>/gi),
  };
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
        const pinned = JSON.parse(readFileSync(PINNED, 'utf8'));
        const unknown = [];
        const files = htmlFiles(fileURLToPath(dir));
        if (files.length === 0)
          throw new Error(`csp-inline-hash-gate: no HTML under ${fileURLToPath(dir)}: nothing was checked`);
        for (const file of files) {
          const found = inlineHashes(readFileSync(file, 'utf8'));
          for (const directive of /** @type {const} */ (['script-src', 'style-src']))
            for (const hash of found[directive])
              if (!pinned[directive].includes(hash)) unknown.push(`${directive} ${hash} in ${file}`);
        }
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
