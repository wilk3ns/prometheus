// Failing controls of the T7 ESLint bans (eslint.web-rules.js): each banned construct, linted as if it lived in a real file of the
// scope it is banned in, must produce the named rule; the same construct outside the scope must not.
import { join } from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '../../..');
const eslint = new ESLint({ cwd: ROOT });

async function ruleIds(code: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: join(ROOT, filePath) });
  const messages = result?.messages ?? [];
  // a parse failure would make every "not banned" assertion pass vacuously
  const fatal = messages.find((m) => m.fatal === true || m.ruleId === null);
  if (fatal !== undefined) throw new Error(`${filePath}: ${fatal.message}`);
  return messages.map((m) => m.ruleId ?? '');
}

const STORAGE_CONTROLS = [
  'localStorage.setItem("k", "v");',
  'window.sessionStorage.getItem("k");',
  'globalThis["indexedDB"].open("db");',
  'document.cookie = "a=b";',
  'const read = () => document.cookie;',
  'const { localStorage: ls } = window;',
  'void caches.open("c");',
  // HIGH-1 (R2 cycle 1): the indirect and newer storage APIs
  'void window[`localStorage`].setItem("k", "v");',
  'void document["coo" + "kie"];',
  'void Reflect.get(globalThis, "localStorage");',
  'const k = "sessionStorage";\nvoid k;',
  'void navigator.storage.getDirectory();',
  'void window.navigator.storage.persist();',
  'const { storage } = navigator;\nvoid storage;',
  'void navigator.serviceWorker.register("/sw.js");',
  'void cookieStore.set("a", "b");',
];

/** Every shipped source tree the zero-storage ban covers (ENG-T7 1.1 items 2 and 4), one real file each. */
const ZERO_STORAGE_SOURCES = [
  'packages/telemetry-core/src/index.ts',
  'packages/feedback-whisper/src/index.ts',
  'packages/ui-tokens/src/primitives/language-switch.tsx',
  'packages/api-client/src/token.ts',
  'apps/web-app/src/locale.ts',
  'apps/web-ops/src/router.tsx',
  'apps/web-public/src/probes/HydrationProbe.tsx',
];

describe('zero client storage (ENG-T7 1.1, ADR-12.1)', () => {
  it.each(STORAGE_CONTROLS)('bans `%s` in telemetry-core (typed TS)', async (code) => {
    const ids = await ruleIds(`${code}\nexport {};\n`, 'packages/telemetry-core/src/index.ts');
    expect(ids.some((id) => id === 'no-restricted-syntax' || id === 'no-restricted-globals')).toBe(true);
  });

  it.each(ZERO_STORAGE_SOURCES)('bans storage in %s', async (file) => {
    for (const code of ['localStorage.setItem("k", "v");', 'document.cookie = "a=b";']) {
      const ids = await ruleIds(`${code}\nexport {};\n`, file);
      expect(
        ids.some((id) => id === 'no-restricted-syntax' || id === 'no-restricted-globals'),
        `${file}: ${code}`,
      ).toBe(true);
    }
  });

  it('bans storage inside an .astro frontmatter and client script', async () => {
    const astro =
      '---\nconst x = document.cookie;\n---\n<p>{x}</p>\n<script>\nlocalStorage.setItem("k", "v");\n</script>\n';
    const ids = await ruleIds(astro, 'apps/web-public/src/pages/index.astro');
    expect(
      ids.filter((id) => id === 'no-restricted-syntax' || id === 'no-restricted-globals').length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('leaves ordinary code and test files alone', async () => {
    const plain = await ruleIds(
      'export const n = [1, 2].map((x) => x * 2);\nexport const href = window.location.href;\n',
      'apps/web-app/src/locale.ts',
    );
    expect(plain).not.toContain('no-restricted-syntax');
    // tests probe storage on purpose (telemetry-core's runtime traps); only shipped sources are covered
    const test = await ruleIds(
      'export const names = ["localStorage"];\n',
      'packages/telemetry-core/test/telemetry.test.ts',
    );
    expect(test).not.toContain('no-restricted-syntax');
  });
});

describe('no markup or style injection (ENG-T7 1.1, ADR-S-T7-05)', () => {
  it.each(['<div dangerouslySetInnerHTML={{ __html: "x" }} />', '<div style={{ color: "red" }} />'])(
    'bans `%s` on a web surface',
    async (jsx) => {
      // linted as the text of a real web-app source file (the TS project service needs an existing path)
      const ids = await ruleIds(`export const C = () => ${jsx};\n`, 'apps/web-app/src/portal/ReferView.tsx');
      expect(ids).toContain('no-restricted-syntax');
    },
  );

  it('bans innerHTML assignment and set:html', async () => {
    expect(
      await ruleIds('document.body.innerHTML = "x";\nexport {};\n', 'apps/web-ops/src/router.tsx'),
    ).toContain('no-restricted-syntax');
    expect(
      await ruleIds('---\n---\n<p set:html={"x"} />\n', 'apps/web-public/src/pages/index.astro'),
    ).toContain('astro/no-set-html-directive');
  });
});

describe('API paths are built with apiPath (R2 HIGH-2, ADR-S-T7-10)', () => {
  it.each([
    'export const p = (id: string) => `/api/v1/applications/${id}/withdraw`;',
    'export const p = (id: string) => "/api/v1/applications/" + id;',
    // MED-B: any tag other than apiPath is no exemption
    'export const p = (id: string) => String.raw`/api/v1/applications/${id}/withdraw`;',
  ])('bans `%s`', async (code) => {
    expect(await ruleIds(code, 'apps/web-app/src/locale.ts')).toContain('no-restricted-syntax');
  });

  it('allows the apiPath tag and constant paths', async () => {
    const ids = await ruleIds(
      'import { apiPath } from "@prometheus/api-client";\nexport const p = (id: string) => apiPath`/api/v1/applications/${id}/withdraw`;\nexport const q = `/api/v1/me`;\n',
      'apps/web-app/src/locale.ts',
    );
    expect(ids).not.toContain('no-restricted-syntax');
  });
});

describe('import allowlist (ADR-S-T7-01)', () => {
  it('bans backend workspace packages and direct react imports in an app', async () => {
    const ids = await ruleIds(
      'import { sha256Hex } from "@prometheus/kernel";\nimport { useState } from "react";\nexport const x = [sha256Hex, useState];\n',
      'apps/web-app/src/locale.ts',
    );
    expect(ids.filter((id) => id === 'no-restricted-imports')).toHaveLength(2);
  });

  it('allows the six frontend-facing packages', async () => {
    const ids = await ruleIds(
      'import { BRAND_VAULT_PIN } from "@prometheus/ui-tokens";\nexport const x = BRAND_VAULT_PIN;\n',
      'apps/web-app/src/locale.ts',
    );
    expect(ids).not.toContain('no-restricted-imports');
  });

  it('allows only type imports of @prometheus/contracts in telemetry-core', async () => {
    const value = await ruleIds(
      'import { ProblemDetails } from "@prometheus/contracts";\nexport const x = ProblemDetails;\n',
      'packages/telemetry-core/src/index.ts',
    );
    expect(value).toContain('@typescript-eslint/no-restricted-imports');
    const typeOnly = await ruleIds(
      'import type { ProblemDetails } from "@prometheus/contracts";\nexport type X = ProblemDetails;\n',
      'packages/telemetry-core/src/index.ts',
    );
    expect(typeOnly).not.toContain('@typescript-eslint/no-restricted-imports');
  });
});
