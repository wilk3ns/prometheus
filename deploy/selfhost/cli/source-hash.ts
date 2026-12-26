import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * What the first-party images were BUILT FROM: a sha256 over the build context exactly as Docker would send it (the allow-list `deploy/images/Dockerfile.dockerignore`, last matching line wins, a
 * pattern matches a path or any parent of it) plus the Dockerfile and the allow-list themselves. `up --build` writes it into every image as the label {@link SOURCE_HASH_LABEL}; `up` without
 * `--build` compares it with the sources on this computer NOW (R1 S-4: an update of the program left the old images in place and the new settings started them into a restart loop).
 */
export const SOURCE_HASH_LABEL = 'com.prometheus.source-hash';

const DOCKERFILE = 'deploy/images/Dockerfile';
const IGNORE_FILE = 'deploy/images/Dockerfile.dockerignore';
/** Directories that are never part of a context and never hold anything an allow-list line re-includes. */
const NEVER_DESCEND = new Set([
  'node_modules',
  '.git',
  '.turbo',
  '.astro',
  'dist',
  'dist-prod',
  'dist-probe',
  '.secrets',
]);

interface Pattern {
  readonly negated: boolean;
  readonly matches: RegExp;
}

/** One dockerignore line as a root-anchored matcher: `**` crosses directories, `*` and `?` do not; a leading `/` is the root and is dropped. */
function compile(line: string): Pattern {
  const negated = line.startsWith('!');
  const text = (negated ? line.slice(1) : line).trim().replace(/^\/+/, '').replace(/\/+$/, '');
  let source = '';
  for (let i = 0; i < text.length;) {
    if (text.startsWith('**/', i)) {
      source += '(?:.*/)?';
      i += 3;
    } else if (text.startsWith('**', i)) {
      source += '.*';
      i += 2;
    } else if (text[i] === '*') {
      source += '[^/]*';
      i += 1;
    } else if (text[i] === '?') {
      source += '[^/]';
      i += 1;
    } else {
      source += (text[i] ?? '').replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return { negated, matches: new RegExp(`^${source}$`) };
}

export function parseIgnore(text: string): Pattern[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map(compile);
}

/** Is `path` (slash-separated, relative to the context root) sent to the build? The last pattern that matches the path or one of its parents decides. */
export function inContext(patterns: readonly Pattern[], path: string): boolean {
  const parts = path.split('/');
  const candidates = parts.map((_, index) => parts.slice(0, index + 1).join('/'));
  let included = true;
  for (const pattern of patterns)
    if (candidates.some((c) => pattern.matches.test(c))) included = pattern.negated;
  return included;
}

function* walk(root: string, relative: string): Generator<string> {
  for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
    const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!NEVER_DESCEND.has(entry.name)) yield* walk(root, path);
    } else if (entry.isFile()) yield path;
  }
}

/** The context's files, in a fixed order. */
export function contextFiles(root: string): string[] {
  const patterns = parseIgnore(readFileSync(join(root, IGNORE_FILE), 'utf8'));
  return [...walk(root, '')].filter((path) => inContext(patterns, path)).sort();
}

export function sourceHash(root: string): string {
  const hash = createHash('sha256');
  for (const path of [...contextFiles(root), DOCKERFILE, IGNORE_FILE].sort()) {
    hash.update(
      `${path}\0${createHash('sha256')
        .update(readFileSync(join(root, path)))
        .digest('hex')}\n`,
    );
  }
  return hash.digest('hex');
}
