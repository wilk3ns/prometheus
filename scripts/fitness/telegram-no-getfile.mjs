// Layer 3 of the Telegram file-download ban (TC-19 F-26): scans every source file AND every built file under apps/ and packages/ and fails
// when the file-download method name or its `/file/bot` download path appears anywhere, or when the Bot API host appears outside
// `packages/infra-adapters/telegram/` (source) and `packages/infra-adapters/dist/telegram/` (build). Layer 1 is the closed `BotMethod`
// union, layer 2 the ESLint literal rule (`eslint.telegram-rules.js`). Wired into `pnpm lint`.
//
//   node scripts/fitness/telegram-no-getfile.mjs [root]      root defaults to the repository root
//
// `test/fixtures/telegram/**` is exempt: the failing controls of the bans live there.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// The method name matches as a whole identifier (any case): a longer identifier that merely starts with it, such as V8's
// `CallSite#getFileName` in a bundled dependency, is not the Bot API method (T7 M-0.0: the Astro server build ships one via `depd`).
const DOWNLOAD = new RegExp(['\\bget', 'File\\b', '|[/]file[/]', 'bot'].join(''), 'i');
const HOST = new RegExp(['api[.]telegram', '[.]org'].join(''), 'i');
const SCANNED = /\.[cm]?[jt]s$/;
const SKIPPED_DIRS = new Set(['node_modules', '.turbo', '.git']);
const HOST_ALLOWED = /^packages\/infra-adapters\/(?:dist\/)?telegram\//;
const EXEMPT = /(?:^|\/)test\/fixtures\/telegram\//;

/** @returns {string[]} the posix-style paths (relative to `root`) of every scannable file under `apps/` and `packages/`. */
export function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (SKIPPED_DIRS.has(name)) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (SCANNED.test(name)) out.push(relative(root, full).split(sep).join('/'));
    }
  };
  for (const top of ['apps', 'packages']) {
    try {
      walk(join(root, top));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return out;
}

/** @returns {{file: string, rule: 'download' | 'host'}[]} */
export function scan(root) {
  const violations = [];
  for (const file of listFiles(root)) {
    if (EXEMPT.test(file)) continue;
    const text = readFileSync(join(root, file), 'utf8');
    if (DOWNLOAD.test(text)) violations.push({ file, rule: 'download' });
    if (HOST.test(text) && !HOST_ALLOWED.test(file)) violations.push({ file, rule: 'host' });
  }
  return violations;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const violations = scan(root);
  for (const v of violations)
    console.error(
      `telegram fitness: ${v.file}: ${v.rule === 'download' ? 'names the file-download method or path (banned, TC-19 F-26)' : 'names the Bot API host outside packages/infra-adapters/telegram/'}`,
    );
  if (violations.length > 0) process.exit(1);
  console.log(`telegram fitness: ${listFiles(root).length} files scanned (src and dist), 0 violations`);
}
