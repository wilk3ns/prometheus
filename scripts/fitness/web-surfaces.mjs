// T7 web-surface fitness (wired into `pnpm lint`). Scans the frontend sources and whatever production build output exists:
//   third-party-font  fonts.googleapis.com / fonts.gstatic.com anywhere (ADR-S-T7-06, ENG-T7 1.1: self-hosted fonts only)
//   cdn               a public JS/CSS CDN host anywhere (no CDN assets; vendor origins live only in the edge CSP matrix)
//   astro-style       a <style> block in an .astro file (ADR-S-T7-05: CSS Modules only; Astro would inline it)
//   astro-is-inline   `is:inline` in an .astro file (skips bundling, so the script/style escapes the CSP hash gate, ADR-S-T7-09)
//   local-in-prod     a local adapter or the dev API in a production build (ADR-S-T7-12)
//   probe-in-prod     the P-2 probe route in the production web-public build (it belongs in dist-probe/ only)
//
//   node scripts/fitness/web-surfaces.mjs [root]      root defaults to the repository root
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_DIRS = [
  'apps/web-public/src',
  'apps/web-app/src',
  'apps/web-ops/src',
  'apps/web-app/index.html',
  'apps/web-ops/index.html',
  'packages/ui-tokens/src',
  'packages/telemetry-core/src',
  'packages/feedback-whisper/src',
  'packages/api-client/src',
];
/** production build output only (dist-probe/ is a probe build and never deployed) */
const DIST_DIRS = ['apps/web-public/dist/client', 'apps/web-app/dist', 'apps/web-ops/dist'];
const SCANNED = /\.(?:[cm]?[jt]sx?|astro|css|html|map)$/;

const THIRD_PARTY_FONT = new RegExp(['fonts[.]google', 'apis[.]com|fonts[.]gstatic[.]com'].join(''), 'i');
const CDN =
  /(?:cdn[.]jsdelivr[.]net|unpkg[.]com|cdnjs[.]cloudflare[.]com|esm[.]sh|cdn[.]skypack[.]dev|ga[.]jspm[.]io)/i;
const LOCAL_IN_PROD = /adapters[/\\]local[/\\]|[/]api[/]v1[/]dev[/]/;
const PROBE = /__probes/;

/** @returns {string[]} posix paths (relative to root) of every scannable file under `entries` */
function listFiles(root, entries) {
  const out = [];
  const walk = (full) => {
    if (statSync(full).isDirectory()) {
      for (const name of readdirSync(full)) if (name !== 'node_modules') walk(join(full, name));
    } else if (SCANNED.test(full)) out.push(relative(root, full).split(sep).join('/'));
  };
  for (const entry of entries) if (existsSync(join(root, entry))) walk(join(root, entry));
  return out;
}

/** @returns {{ file: string, rule: string }[]} */
export function scan(root) {
  const violations = [];
  const flag = (file, rule) => violations.push({ file, rule });
  for (const file of listFiles(root, SOURCE_DIRS)) {
    const text = readFileSync(join(root, file), 'utf8');
    if (THIRD_PARTY_FONT.test(text)) flag(file, 'third-party-font');
    if (CDN.test(text)) flag(file, 'cdn');
    if (file.endsWith('.astro')) {
      if (/<style[\s>]/i.test(text)) flag(file, 'astro-style');
      if (/\bis:inline\b/.test(text)) flag(file, 'astro-is-inline');
    }
  }
  for (const file of listFiles(root, DIST_DIRS)) {
    const text = readFileSync(join(root, file), 'utf8');
    if (THIRD_PARTY_FONT.test(text)) flag(file, 'third-party-font');
    if (CDN.test(text)) flag(file, 'cdn');
    if (LOCAL_IN_PROD.test(text)) flag(file, 'local-in-prod');
    if (file.startsWith('apps/web-public/') && PROBE.test(text)) flag(file, 'probe-in-prod');
  }
  return violations;
}

const here = fileURLToPath(import.meta.url);
if (process.argv[1] && join(process.argv[1]) === here) {
  const root = process.argv[2] ?? join(dirname(here), '../..');
  const violations = scan(root);
  if (violations.length > 0) {
    console.error('web-surfaces fitness FAILED:');
    for (const { file, rule } of violations) console.error(`  ${rule}: ${file}`);
    process.exit(1);
  }
  console.log('web-surfaces fitness: 0 violations');
}
