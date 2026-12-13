// Failing controls of scripts/fitness/web-surfaces.mjs: a scratch tree shaped like the repository, one violation per rule.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { scan } from '../../../scripts/fitness/web-surfaces.mjs';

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

    expect(scan(scratch).sort((a, b) => a.file.localeCompare(b.file))).toEqual([
      { file: 'apps/web-app/dist/assets/index.js', rule: 'local-in-prod' },
      { file: 'apps/web-app/index.html', rule: 'cdn' },
      { file: 'apps/web-ops/dist/assets/index.js.map', rule: 'local-in-prod' },
      { file: 'apps/web-public/dist/client/index.html', rule: 'probe-in-prod' },
      { file: 'apps/web-public/src/pages/a.astro', rule: 'astro-style' },
      { file: 'apps/web-public/src/pages/b.astro', rule: 'astro-is-inline' },
      { file: 'packages/ui-tokens/src/css/fonts.css', rule: 'third-party-font' },
    ]);
  });

  it('the real repository (sources and whatever is built) has 0 violations', () => {
    expect(scan(ROOT)).toEqual([]);
  });
});
