import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseRuntimeConfig, SITE_PLACEHOLDER, type RuntimeConfig } from '@prometheus/runtime-config';
import { EdgeRefusal } from '../src/errors.js';
import { prepareWebRoots, type CspPins } from '../src/web-root.js';
import * as real from '../../web-public/csp/inline-hashes.mjs';

const hashOf = (body: string): string =>
  `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`;
const pinsFor = (scripts: string[], styles: string[] = []): CspPins => ({
  pinned: { 'script-src': scripts, 'style-src': styles },
  unpinnedInline: real.unpinnedInline,
  inlineHashes: real.inlineHashes,
});

const config = (over: Record<string, unknown> = {}): RuntimeConfig =>
  parseRuntimeConfig({
    v: 1,
    domain: 'prometheusedu.localhost',
    origins: {
      site: 'https://prometheusedu.localhost:9443',
      app: 'https://app.prometheusedu.localhost:9443',
      pay: 'https://pay.prometheusedu.localhost:9443',
      ops: 'https://ops.prometheusedu.localhost:9443',
      blob: 'https://blob.prometheusedu.localhost:9443',
    },
    vendorMode: 'rehearsal',
    googleClientId: null,
    appleClientId: null,
    turnstileSiteKey: null,
    stripePublishableKey: null,
    voice: false,
    telegramBot: null,
    ...over,
  });

let tmp: string;
let dist: { public: string; app: string; ops: string };
let run: string;
const write = (path: string, text: string): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};
const INLINE = 'window.__ok=1';
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'edge-web-'));
  dist = {
    public: join(tmp, 'dist', 'public'),
    app: join(tmp, 'dist', 'app'),
    ops: join(tmp, 'dist', 'ops'),
  };
  run = join(tmp, 'run');
  mkdirSync(run);
  write(
    join(dist.public, 'index.html'),
    `<html><head><link rel="canonical" href="${SITE_PLACEHOLDER.site}/az/"><script>${INLINE}</script></head><body><a href="${SITE_PLACEHOLDER.app}/start">go</a></body></html>`,
  );
  write(join(dist.public, 'sitemap.xml'), `<loc>${SITE_PLACEHOLDER.site}/az/</loc>`);
  write(join(dist.public, 'robots.txt'), `Sitemap: ${SITE_PLACEHOLDER.site}/sitemap.xml`);
  write(join(dist.public, '_astro', 'a.js'), 'export const x = 1;');
  write(join(dist.app, 'index.html'), '<html><script type="module" src="/assets/a.js"></script></html>');
  write(join(dist.ops, 'index.html'), '<html><script type="module" src="/assets/o.js"></script></html>');
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const prepare = (pins = pinsFor([hashOf(INLINE)]), runtime = config()) =>
  prepareWebRoots({ dist, run }, runtime, pins);
const refusal = (fn: () => unknown): EdgeRefusal => {
  try {
    fn();
  } catch (error) {
    if (error instanceof EdgeRefusal) return error;
    throw error;
  }
  throw new Error('no refusal');
};

describe('[ADR-S-T8-04, P3 hand-back] the web roots the edge renders at start', () => {
  it('copies the public build to the run directory, substitutes every placeholder, and leaves the image tree byte-identical', () => {
    const before = readFileSync(join(dist.public, 'index.html'), 'utf8');
    const roots = prepare();
    const html = readFileSync(join(roots.public, 'index.html'), 'utf8');
    expect(html).toContain('href="https://prometheusedu.localhost:9443/az/"');
    expect(html).toContain('href="https://app.prometheusedu.localhost:9443/start"');
    expect(html).not.toContain('site.invalid');
    expect(readFileSync(join(roots.public, 'sitemap.xml'), 'utf8')).toBe(
      '<loc>https://prometheusedu.localhost:9443/az/</loc>',
    );
    expect(readFileSync(join(roots.public, 'robots.txt'), 'utf8')).toContain(
      'https://prometheusedu.localhost:9443/sitemap.xml',
    );
    expect(readFileSync(join(dist.public, 'index.html'), 'utf8')).toBe(before);
    expect(roots.app).toBe(dist.app);
    expect(roots.ops).toBe(dist.ops);
  });

  it('renders /runtime-config.js from the validated values, read-only, one frozen assignment', () => {
    const roots = prepare();
    const file = join(roots.config, 'runtime-config.js');
    const text = readFileSync(file, 'utf8');
    expect(text.startsWith('globalThis.__PROMETHEUS_RUNTIME__=Object.freeze({')).toBe(true);
    expect(text).toContain('"vendorMode":"rehearsal"');
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o444);
    expect(text.split('\n').filter((l) => l !== '')).toHaveLength(1);
  });

  it('a value cannot inject script: hostile identifiers are escaped as script literals, or refused by their shape before they get here', () => {
    // the shape check is the first line of defence (plan.test.ts); the renderer is the second: even a value that passed the shape cannot close a script element
    const roots = prepare(undefined, config({ turnstileSiteKey: 'a-b_c', googleClientId: 'x.y-z' }));
    const text = readFileSync(join(roots.config, 'runtime-config.js'), 'utf8');
    expect(text).not.toMatch(/<\/script|<!--|\u2028|\u2029/);
    expect(() => config({ turnstileSiteKey: '</script><script>alert(1)' })).toThrow();
    expect(() => config({ googleClientId: "x';alert(1)//" })).toThrow();
    expect(() =>
      config({ origins: { ...config().origins, site: 'https://prometheusedu.localhost:9443/"><script>' } }),
    ).toThrow();
  });

  it('[EDGE_PLACEHOLDER_LEFT] a placeholder the substitution does not reach stops the start, naming the file (control: the same tree without it starts)', () => {
    write(join(dist.public, '_astro', 'leak.js'), `const u = "${SITE_PLACEHOLDER.site}";`);
    const error = refusal(() => prepare());
    expect(error.codes).toEqual(['EDGE_PLACEHOLDER_LEFT']);
    expect(error.issues.join('\n')).toContain('leak.js');
    rmSync(join(dist.public, '_astro', 'leak.js'));
    expect(() => prepare()).not.toThrow();
    // the same in an app tree (never substituted)
    write(join(dist.app, 'assets', 'a.js'), `fetch("${SITE_PLACEHOLDER.app}")`);
    expect(refusal(() => prepare()).codes).toEqual(['EDGE_PLACEHOLDER_LEFT']);
  });

  it('[EDGE_INLINE_NOT_PINNED] the CSP hash pass runs AFTER the substitution and refuses an inline block that is not pinned', () => {
    // a block that is not pinned at all
    expect(refusal(() => prepare(pinsFor([]))).codes).toEqual(['EDGE_INLINE_NOT_PINNED']);
    // a block that CONTAINS a placeholder: its pinned hash is the hash of the substituted bytes, so the pass must run after the substitution
    const body = `window.site="${SITE_PLACEHOLDER.site}"`;
    write(join(dist.public, 'index.html'), `<html><script>${body}</script></html>`);
    const substituted = body.replace(SITE_PLACEHOLDER.site, 'https://prometheusedu.localhost:9443');
    expect(() => prepare(pinsFor([hashOf(substituted)]))).not.toThrow();
    expect(refusal(() => prepare(pinsFor([hashOf(body)]))).codes).toEqual(['EDGE_INLINE_NOT_PINNED']);
    // control: a data block (JSON-LD) is never executed and needs no pin
    write(
      join(dist.public, 'index.html'),
      '<html><script type="application/ld+json">{"a":1}</script></html>',
    );
    expect(() => prepare(pinsFor([]))).not.toThrow();
  });

  it('[EDGE_INLINE_NOT_PINNED] the app and ops pages must carry no inline block at all (their policy has no hash source)', () => {
    write(join(dist.ops, 'index.html'), '<html><script>boot()</script></html>');
    expect(refusal(() => prepare()).codes).toEqual(['EDGE_INLINE_NOT_PINNED']);
    write(join(dist.ops, 'index.html'), '<html><style>body{}</style></html>');
    expect(refusal(() => prepare()).codes).toEqual(['EDGE_INLINE_NOT_PINNED']);
  });

  it("a missing build is refused by name; a second start replaces the first one's output", () => {
    rmSync(join(dist.ops, 'index.html'));
    expect(refusal(() => prepare()).codes).toEqual(['EDGE_WEB_BUILD_MISSING']);
    write(join(dist.ops, 'index.html'), '<html></html>');
    prepare();
    write(join(run, 'public', 'stale.html'), 'stale');
    prepare();
    expect(readdirSync(join(run, 'public'))).not.toContain('stale.html');
  });
});
