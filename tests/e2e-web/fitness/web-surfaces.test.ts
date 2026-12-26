// Failing controls of scripts/fitness/web-surfaces.mjs: a scratch tree shaped like the repository, one violation per rule.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { pendingMarkers, scan } from '../../../scripts/fitness/web-surfaces.mjs';

const ROOT = join(import.meta.dirname, '../../..');
const scratch = mkdtempSync(join(tmpdir(), 'web-fitness-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function put(file: string, text: string): void {
  mkdirSync(dirname(join(scratch, file)), { recursive: true });
  writeFileSync(join(scratch, file), text);
}

// assembled so this test file itself never contains the banned hosts
const GOOGLE_FONTS = ['https://fonts.', 'googleapis.com/css2?family=Inter'].join('');

describe('web-surfaces fitness', () => {
  it('flags each banned construct in sources and in production builds', () => {
    put('packages/ui-tokens/src/css/fonts.css', `@import url('${GOOGLE_FONTS}');`);
    put('apps/web-app/index.html', `<script src="https://${['unpkg', 'com'].join('.')}/preact"></script>`);
    put(
      'apps/web-public/src/pages/a.astro',
      '---\n---\n<p>x</p>\n<style>p{color:var(--color-ink-primary)}</style>\n',
    );
    put('apps/web-public/src/pages/b.astro', '---\n---\n<script is:inline>void 0</script>\n');
    put('apps/web-app/dist/assets/index.js', 'fetch("/api/v1/dev/time-travel")');
    put('apps/web-ops/dist/assets/index.js.map', '{"sources":["../src/adapters/local/webauthn.ts"]}');
    put('apps/web-public/dist/client/index.html', '<a href="/__probes/islands/">x</a>');
    put(
      'apps/web-public/dist-probe/client/__probes/islands/index.html',
      '<a href="/__probes/islands/">probe build is fine</a>',
    );
    // client storage in a production build (HIGH-1): assembled so this file holds no storage identifier as one token
    const ls = ['local', 'Storage'].join('');
    const ss = ['session', 'Storage'].join('');
    put('apps/web-public/dist/client/_astro/pay.js', `${ls}.setItem("k","v")`);
    put('apps/web-public/dist/client/_astro/apex.js', `document.${['coo', 'kie'].join('')}="a=b"`);
    put(
      'apps/web-public/dist/client/_astro/stripe.js',
      `navigator.${['service', 'Worker'].join('')}.register("/sw.js")`,
    );
    put('apps/web-public/dist/client/_astro/opfs.js', `navigator.storage.${['get', 'Directory'].join('')}()`);
    put('apps/web-public/dist/client/_astro/cache.js', `caches.${'open'}("c")`);
    // the TanStack scroll-restoration probe is exempt on app./ops. only, and only in its exact shape
    const tanstack = `function Qr(){try{return ${ss}}catch{return}}var $r=\`tsr-scroll-restoration-v1_3\`,ei=Qr();`;
    put('apps/web-app/dist/assets/router.js', tanstack);
    put(
      'apps/web-ops/dist/assets/router.js',
      `${tanstack}addEventListener("pagehide",()=>${ss}.setItem("x","y"))`,
    );
    put('apps/web-public/dist/client/_astro/router.js', tanstack);
    // NIT-B: the exemption applies at most once per chunk
    put('apps/web-app/dist/assets/twice.js', `${tanstack}${tanstack}`);
    // a source map in a deployable build (NIT-2)
    put('apps/web-app/dist/assets/index-abc.js', '0;\n//# sourceMappingURL=index-abc.js.map');

    const byFileThenRule = (a: { file: string; rule: string }, b: { file: string; rule: string }) =>
      a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule);
    expect(scan(scratch).sort(byFileThenRule)).toEqual([
      { file: 'apps/web-app/dist/assets/index-abc.js', rule: 'sourcemap-in-prod' },
      { file: 'apps/web-app/dist/assets/index.js', rule: 'local-in-prod' },
      { file: 'apps/web-app/dist/assets/twice.js', rule: 'client-storage' },
      { file: 'apps/web-app/index.html', rule: 'cdn' },
      { file: 'apps/web-ops/dist/assets/index.js.map', rule: 'local-in-prod' },
      { file: 'apps/web-ops/dist/assets/index.js.map', rule: 'sourcemap-in-prod' },
      { file: 'apps/web-ops/dist/assets/router.js', rule: 'client-storage' },
      { file: 'apps/web-public/dist/client/_astro/apex.js', rule: 'client-storage' },
      { file: 'apps/web-public/dist/client/_astro/cache.js', rule: 'client-storage' },
      { file: 'apps/web-public/dist/client/_astro/opfs.js', rule: 'client-storage' },
      { file: 'apps/web-public/dist/client/_astro/pay.js', rule: 'client-storage' },
      { file: 'apps/web-public/dist/client/_astro/router.js', rule: 'client-storage' },
      { file: 'apps/web-public/dist/client/_astro/stripe.js', rule: 'client-storage' },
      { file: 'apps/web-public/dist/client/index.html', rule: 'probe-in-prod' },
      { file: 'apps/web-public/src/pages/a.astro', rule: 'astro-style' },
      { file: 'apps/web-public/src/pages/b.astro', rule: 'astro-is-inline' },
      { file: 'packages/ui-tokens/src/css/fonts.css', rule: 'third-party-font' },
    ]);
  });

  it('the privacy notice may name the storage APIs it says are never used: those pages, those spans, once (failing controls)', () => {
    const root = mkdtempSync(join(tmpdir(), 'web-fitness-privacy-'));
    const span = '<span data-mono>localStorage</span>';
    try {
      const at = (file: string, text: string) => {
        const full = join(root, 'apps/web-public/dist/client', file);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, text);
      };
      at('en/privacy/index.html', `<p>${span}, <span data-mono>sessionStorage</span> are never used</p>`);
      expect(scan(root)).toEqual([]);
      at('en/terms/index.html', `<p>${span}</p>`);
      at('az/privacy/index.html', `<p>${span} ${span}</p>`);
      at('ru/privacy/index.html', `<p>${span}</p><script>localStorage.setItem('a','b')</script>`);
      expect(scan(root)).toEqual(
        ['az/privacy', 'en/terms', 'ru/privacy'].map((page) => ({
          file: `apps/web-public/dist/client/${page}/index.html`,
          rule: 'client-storage',
        })),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('ADR-S-T7-21: the guard vendor profile is named only by the guard, its module and the Stripe specs', () => {
    const root = mkdtempSync(join(tmpdir(), 'web-fitness-vendor-'));
    try {
      const at = (file: string, text: string) => {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
      };
      // assembled so this file itself holds the option name only in these strings
      const use = `test.use({ ${['vendor', 'Profile'].join('')}: 'stripe' });`;
      at('tests/e2e-web/support/guard.ts', use);
      at('tests/e2e-web/support/vendor-profile.ts', use);
      at('tests/e2e-web/specs/stripe/pay-stripe.spec.ts', use);
      at('tests/e2e-web/specs/web-public/pay-shell.spec.ts', use);
      at('tests/e2e-web/support/edge.ts', use);
      at(
        'tests/e2e-web/playwright.config.ts',
        `export default { use: { ${['vendor', 'Profile'].join('')}: 'stripe' } };`,
      );
      expect(scan(root).sort((a, b) => a.file.localeCompare(b.file))).toEqual([
        { file: 'tests/e2e-web/playwright.config.ts', rule: 'vendor-profile' },
        { file: 'tests/e2e-web/specs/web-public/pay-shell.spec.ts', rule: 'vendor-profile' },
        { file: 'tests/e2e-web/support/edge.ts', rule: 'vendor-profile' },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the real repository (sources and whatever is built) has 0 violations', () => {
    expect(scan(ROOT)).toEqual([]);
  });
});

// R3b M-2: release-pending markers ship in local builds (listed) and fail the release gate; a page without one passes it
describe('release gate: release-pending markers', () => {
  const tree = mkdtempSync(join(tmpdir(), 'web-release-'));
  afterAll(() => rmSync(tree, { recursive: true, force: true }));
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(tree, file)), { recursive: true });
    writeFileSync(join(tree, file), text);
  };
  write(
    'apps/web-public/dist/client/en/index.html',
    '<section data-copy-pending="testimonials"><p data-copy-pending="refund">x</p></section>',
  );
  write('apps/web-public/dist/client/en/terms/index.html', '<article data-legal-pending="terms">x</article>');
  write('apps/web-public/dist/client/_astro/pay.js', 'h("section",{"data-legal-pending":"reassurance"})');
  write('apps/web-public/dist/client/en/wiki-free/index.html', '<p>no marker</p>');

  it('lists every marker in HTML and in built islands', () => {
    expect(pendingMarkers(tree)).toEqual([
      'apps/web-public/dist/client/_astro/pay.js data-legal-pending=reassurance',
      'apps/web-public/dist/client/en/index.html data-copy-pending=refund',
      'apps/web-public/dist/client/en/index.html data-copy-pending=testimonials',
      'apps/web-public/dist/client/en/terms/index.html data-legal-pending=terms',
    ]);
  });

  it('only a release run fails on them (failing control)', () => {
    expect(scan(tree).filter((v) => v.rule === 'release-pending')).toEqual([]);
    expect(
      scan(tree, { release: true })
        .filter((v) => v.rule === 'release-pending')
        .map((v) => v.file),
    ).toEqual([
      'apps/web-public/dist/client/_astro/pay.js',
      'apps/web-public/dist/client/en/index.html',
      'apps/web-public/dist/client/en/index.html',
      'apps/web-public/dist/client/en/terms/index.html',
    ]);
  });

  it.skipIf(!existsSync(join(ROOT, 'apps/web-public/dist/client/en/index.html')))(
    'the current apex build carries the landing copy markers (needs `pnpm build`)',
    () => {
      const markers = pendingMarkers(ROOT).filter((m) =>
        m.startsWith('apps/web-public/dist/client/en/index.html'),
      );
      // R4a M-4: the price slots and offer labels are release-pending until marketing / finance confirm the pricing copy
      // R4a c2 H-2: the non-price figures (agency comparisons, examples, grant) are release-pending as a whole
      expect(markers.map((m) => m.split(' ')[1])).toEqual([
        'data-copy-pending=figures',
        'data-copy-pending=pricing',
        'data-copy-pending=refund',
        'data-copy-pending=testimonials',
      ]);
    },
  );
});
