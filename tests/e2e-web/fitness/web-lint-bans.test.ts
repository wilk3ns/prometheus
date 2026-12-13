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
];

describe('zero client storage (ENG-T7 1.1, ADR-12.1)', () => {
  it.each(STORAGE_CONTROLS)('bans `%s` in telemetry-core (typed TS)', async (code) => {
    const ids = await ruleIds(`${code}\nexport {};\n`, 'packages/telemetry-core/src/index.ts');
    expect(ids.some((id) => id === 'no-restricted-syntax' || id === 'no-restricted-globals')).toBe(true);
  });

  it('bans storage in feedback-whisper and in web-public islands', async () => {
    for (const file of [
      'packages/feedback-whisper/src/index.ts',
      'apps/web-public/src/probes/HydrationProbe.tsx',
    ]) {
      const ids = await ruleIds('localStorage.setItem("k", "v");\nexport {};\n', file);
      expect(ids, file).toContain('no-restricted-globals');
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

  it('does not apply to web-app (post-login surface, governed by ADR-07 instead)', async () => {
    const ids = await ruleIds('export const n = localStorage.length;\n', 'apps/web-app/src/locale.ts');
    expect(ids).not.toContain('no-restricted-globals');
  });
});

describe('no markup or style injection (ENG-T7 1.1, ADR-S-T7-05)', () => {
  it.each(['<div dangerouslySetInnerHTML={{ __html: "x" }} />', '<div style={{ color: "red" }} />'])(
    'bans `%s` on a web surface',
    async (jsx) => {
      const ids = await ruleIds(`export const C = () => ${jsx};\n`, 'apps/web-app/src/shell.tsx');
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
