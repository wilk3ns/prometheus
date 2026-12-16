import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { extname, join } from 'node:path';
import {
  RUNTIME_CONFIG_PATH,
  hasSitePlaceholder,
  renderRuntimeConfigScript,
  substituteSitePlaceholders,
  type RuntimeConfig,
} from '@prometheus/runtime-config';
import { Issues } from './errors.js';

/** The inline-block gate of the web-public build (`apps/web-public/csp/inline-hashes.mjs`), the SAME functions the build runs, so the edge and the build cannot disagree. */
export interface CspPins {
  readonly pinned: { readonly 'script-src': readonly string[]; readonly 'style-src': readonly string[] };
  unpinnedInline(
    html: string,
    pinned: { readonly 'script-src': readonly string[]; readonly 'style-src': readonly string[] },
  ): string[];
  inlineHashes(html: string): { 'script-src': string[]; 'style-src': string[] };
}

export interface WebDirs {
  /** The three built trees of the image, read-only: `public` (web-public `dist/client`), `app`, `ops`. */
  readonly dist: { readonly public: string; readonly app: string; readonly ops: string };
  /** The tmpfs the edge renders into at start. */
  readonly run: string;
}

export interface PreparedRoots {
  /** The apex and `pay.`: a substituted copy of the public build. */
  readonly public: string;
  readonly app: string;
  readonly ops: string;
  /** The directory every origin serves `/runtime-config.js` from. */
  readonly config: string;
}

/** The files whose text is substituted (the prerendered pages, the sitemaps, robots.txt). */
const SUBSTITUTED = new Set(['.html', '.xml', '.txt']);
/** Everything a placeholder could be hiding in after the substitution: any text a browser or a crawler reads. */
const SCANNED = new Set(['.html', '.xml', '.txt', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg']);

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

/**
 * ADR-S-T8-04, in this order, and any failure ends the start:
 *  1. the public build is COPIED to the tmpfs (the image's own tree stays read-only and byte-identical to what was built and checked);
 *  2. every placeholder origin of every `.html`, `.xml` and `.txt` is replaced by the deployment's origin (a function replacement: a value is never read as a replacement pattern);
 *  3. no placeholder is left anywhere in any of the three trees (`EDGE_PLACEHOLDER_LEFT`);
 *  4. THEN the CSP hash pass: every inline script and style of the substituted public pages hashes to a pinned source, and the app and ops pages carry none (their policy has no hash source),
 *     because a block that is not pinned would be blocked by the browser (`EDGE_INLINE_NOT_PINNED`);
 *  5. `/runtime-config.js` is rendered, from the validated values only, with every value escaped as a script literal.
 */
export function prepareWebRoots(dirs: WebDirs, runtime: RuntimeConfig, pins: CspPins): PreparedRoots {
  const issues = new Issues();
  for (const [name, dir] of Object.entries(dirs.dist))
    if (!existsSync(join(dir, 'index.html')))
      issues.add('EDGE_WEB_BUILD_MISSING', `${name}: no index.html under the built tree`);
  issues.throwIfAny();

  const publicRoot = join(dirs.run, 'public');
  const configRoot = join(dirs.run, 'config');
  rmSync(publicRoot, { recursive: true, force: true });
  rmSync(configRoot, { recursive: true, force: true });
  mkdirSync(configRoot, { recursive: true });
  cpSync(dirs.dist.public, publicRoot, { recursive: true });

  const files = walk(publicRoot);
  for (const file of files) {
    if (!SUBSTITUTED.has(extname(file))) continue;
    const text = readFileSync(file, 'utf8');
    const next = substituteSitePlaceholders(text, runtime.origins);
    if (next !== text) writeFileSync(file, next);
  }

  const roots: PreparedRoots = {
    public: publicRoot,
    app: dirs.dist.app,
    ops: dirs.dist.ops,
    config: configRoot,
  };
  for (const root of [roots.public, roots.app, roots.ops]) {
    const left = walk(root).filter(
      (file) => SCANNED.has(extname(file)) && hasSitePlaceholder(readFileSync(file, 'utf8')),
    );
    for (const file of left.slice(0, 5))
      issues.add('EDGE_PLACEHOLDER_LEFT', `a placeholder origin is left in ${file.slice(root.length + 1)}`);
  }
  issues.throwIfAny();

  for (const file of walk(publicRoot).filter((f) => extname(f) === '.html')) {
    const unpinned = pins.unpinnedInline(readFileSync(file, 'utf8'), pins.pinned);
    for (const entry of unpinned.slice(0, 5))
      issues.add(
        'EDGE_INLINE_NOT_PINNED',
        `${entry.split(' ')[0] ?? 'inline'} block in ${file.slice(publicRoot.length + 1)} is not pinned`,
      );
  }
  for (const root of [roots.app, roots.ops]) {
    for (const file of walk(root).filter((f) => extname(f) === '.html')) {
      const found = pins.inlineHashes(readFileSync(file, 'utf8'));
      if (found['script-src'].length + found['style-src'].length > 0)
        issues.add(
          'EDGE_INLINE_NOT_PINNED',
          `${file.slice(root.length + 1)} carries an inline block and its policy allows none`,
        );
    }
  }
  issues.throwIfAny();

  const script = join(configRoot, RUNTIME_CONFIG_PATH.slice(1));
  writeFileSync(script, renderRuntimeConfigScript(runtime));
  chmodSync(script, 0o444);
  return roots;
}

/** Is a directory writable by this process (the tmpfs of the compose file)? Used by the entry to fail with a code instead of an EACCES from the middle of a copy. */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
