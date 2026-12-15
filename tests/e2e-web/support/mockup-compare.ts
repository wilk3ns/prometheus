// Shared plumbing of the mockup-vs-build comparisons (specs/mockup-compare/*, founder directive 2026-12-14): the self-hosted faces the
// mockups' Google Fonts request is answered with, a read-only static server over vault folders, settling a page, band boxes, a
// dependency-free pixel diff (two PNGs drawn on canvases in a blank, unguarded page) and the copy of the final pairs the coordinator shows.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { Browser, Page } from '@playwright/test';

const HERE = import.meta.dirname;
export const OUT = join(HERE, '../test-results/mockup-compare');
/** The pairs kept after the last run (gitignored, tests/e2e-web/.gitignore): a later `playwright test` clears test-results/. */
export const KEEP = join(HERE, '../.mockup-compare-keep');
const FONTS_CSS = join(HERE, '../../../packages/ui-tokens/src/css/fonts.css');

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/** The ui-tokens @font-face rules, pointed at a build's hashed woff2 files (served same-origin under /__fonts/). */
export function fontsCss(buildAssets: string): string {
  const built = readdirSync(buildAssets).filter((name) => name.endsWith('.woff2'));
  return readFileSync(FONTS_CSS, 'utf8').replace(
    /url\('[^']*\/([\w-]+)\.woff2'\)/g,
    (_match, stem: string) => {
      const file = built.find((name) => name.startsWith(`${stem}.`));
      if (file === undefined) throw new Error(`no built font for ${stem} (run pnpm build)`);
      return `url('/__fonts/${file}')`;
    },
  );
}

/**
 * A read-only GET server: `/__fonts.css` and `/__fonts/*` from the build, every other path from the first `roots` entry whose URL prefix
 * matches (`['/mockup/', dir]`), never outside its directory.
 */
export function serveMockup(
  port: number,
  buildAssets: string,
  roots: readonly (readonly [prefix: string, dir: string])[],
): Promise<Server> {
  const css = fontsCss(buildAssets);
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://mockup').pathname);
    if (request.method !== 'GET') return void response.writeHead(405).end();
    if (path === '/__fonts.css')
      return void response.writeHead(200, { 'Content-Type': TYPES['.css'] }).end(css);
    const mounts: readonly (readonly [string, string])[] = [['/__fonts/', buildAssets], ...roots];
    const mount = mounts.find(([prefix]) => path.startsWith(prefix));
    if (mount === undefined) return void response.writeHead(404).end();
    const [prefix, root] = mount;
    const rest = path.slice(prefix.length);
    const file = normalize(join(root, rest === '' ? 'index.html' : rest));
    if (!file.startsWith(resolve(root) + sep) || !existsSync(file) || statSync(file).isDirectory())
      return void response.writeHead(404).end();
    response
      .writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' })
      .end(readFileSync(file));
  });
  return new Promise((done) => server.listen(port, '127.0.0.1', () => done(server)));
}

/** A page for the mockup: its Google Fonts stylesheet is answered with the build's own faces (nothing leaves the machine). */
export async function mockupPage(browser: Browser, width: number, fontsCssUrl: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await context.newPage();
  await page.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) =>
    route.request().url().includes('googleapis')
      ? route.fulfill({ status: 302, headers: { location: fontsCssUrl } })
      : route.abort(),
  );
  return page;
}

/** Waits for fonts, lets every lazy image arrive, returns to the top. */
export async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(async () => {
    for (let y = 0; y < document.documentElement.scrollHeight; y += window.innerHeight / 2) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 40));
    }
    // only images that are drawn: a lazy image inside a hidden pane (the dashboard's inactive views) never loads, so never decodes
    await Promise.all(
      [...document.images]
        .filter((img) => !img.complete && img.getClientRects().length > 0)
        .map((img) => img.decode().catch(() => undefined)),
    );
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(400);
}

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The page-relative union box of the first match of each selector (full viewport width). */
export const unionBox = (page: Page, selectors: readonly string[]): Promise<Box | null> =>
  page.evaluate((list) => {
    const rects = list
      .map((s) => document.querySelector(s)?.getBoundingClientRect())
      .filter((r): r is DOMRect => r !== undefined && r.height > 0);
    if (rects.length === 0) return null;
    const top = Math.min(...rects.map((r) => r.top)) + window.scrollY;
    const bottom = Math.max(...rects.map((r) => r.bottom)) + window.scrollY;
    return {
      x: 0,
      y: Math.round(top),
      width: document.documentElement.clientWidth,
      height: Math.round(bottom - top),
    };
  }, selectors);

export interface PixelDiff {
  readonly width: number;
  readonly height: number;
  /** Both images had the same size (otherwise the common top-left area was compared). */
  readonly sameSize: boolean;
  /** Share of compared pixels whose largest channel difference exceeds 16 (of 255), in percent. */
  readonly percent: number;
}

/** Compares two PNGs pixel by pixel on canvases in a fresh blank page (no dependency, no CSP, no network). */
export async function pixelDiff(browser: Browser, a: Buffer, b: Buffer): Promise<PixelDiff> {
  const page = await browser.newPage();
  try {
    return await page.evaluate(
      async ([one, two]) => {
        const load = async (b64: string): Promise<ImageBitmap> =>
          createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
        const [x, y] = [await load(one), await load(two)];
        const width = Math.min(x.width, y.width);
        const height = Math.min(x.height, y.height);
        const read = (img: ImageBitmap): Uint8ClampedArray => {
          const canvas = new OffscreenCanvas(width, height);
          const context = canvas.getContext('2d');
          if (context === null) throw new Error('no 2d context');
          context.drawImage(img, 0, 0);
          return context.getImageData(0, 0, width, height).data;
        };
        const [p, q] = [read(x), read(y)];
        let differing = 0;
        for (let i = 0; i < p.length; i += 4) {
          const delta = Math.max(
            Math.abs((p[i] ?? 0) - (q[i] ?? 0)),
            Math.abs((p[i + 1] ?? 0) - (q[i + 1] ?? 0)),
            Math.abs((p[i + 2] ?? 0) - (q[i + 2] ?? 0)),
          );
          if (delta > 16) differing += 1;
        }
        return {
          width,
          height,
          sameSize: x.width === y.width && x.height === y.height,
          percent: width * height === 0 ? 100 : Math.round((differing / (width * height)) * 100_000) / 1000,
        };
      },
      [a.toString('base64'), b.toString('base64')] as const,
    );
  } finally {
    await page.close();
  }
}

/** Copies files from test-results/mockup-compare/ into the kept folder, each name prefixed with its surface (`landing-`, `pay-`). */
export function keep(surface: string, ...names: readonly string[]): void {
  mkdirSync(KEEP, { recursive: true });
  for (const name of names) {
    const from = join(OUT, name);
    const to = join(KEEP, name.startsWith(`${surface}-`) ? name : `${surface}-${name}`);
    if (existsSync(from)) copyFileSync(from, to);
  }
}
