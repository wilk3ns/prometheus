// Failing controls of stylelint.config.mjs (ADR-S-T7-05): each banned value fails with the named rule; token-based CSS passes.
import { join } from 'node:path';
import stylelint from 'stylelint';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '../../..');

async function ruleIds(code: string, file = 'apps/web-app/src/control.module.css'): Promise<string[]> {
  const { results } = await stylelint.lint({
    code,
    codeFilename: join(ROOT, file),
    configFile: join(ROOT, 'stylelint.config.mjs'),
  });
  const [result] = results;
  if (result?.parseErrors.length) throw new Error(JSON.stringify(result.parseErrors));
  return (result?.warnings ?? []).map((w) => w.rule);
}

describe('stylelint brand bans (ADR-S-T7-05)', () => {
  it.each([
    ['.a { color: #C94408; }', 'color-no-hex'],
    ['.a { color: white; }', 'color-named'],
    ['.a { color: rgb(0 0 0); }', 'function-disallowed-list'],
    [
      '.a { background-image: linear-gradient(var(--color-parchment), var(--color-alabaster)); }',
      'function-disallowed-list',
    ],
    ['.a { backdrop-filter: blur(8px); }', 'property-disallowed-list'],
    ['.a { font-family: Arial, sans-serif; }', 'declaration-property-value-allowed-list'],
    ['.a { font: 600 1rem/1.5 Arial, sans-serif; }', 'declaration-property-value-allowed-list'],
    ['.a { font: 1rem var(--font-sans); }', 'declaration-property-value-allowed-list'],
    ['.a { border-radius: 8px; }', 'declaration-property-value-allowed-list'],
    ['.a { border-top-left-radius: 3px; }', 'declaration-property-value-allowed-list'],
    ['.a { background-image: url(https://fonts.gstatic.com/x.woff2); }', 'function-url-scheme-allowed-list'],
    ['.a { background-image: url(data:image/png;base64,AAAA); }', 'function-url-scheme-allowed-list'],
  ])('bans `%s` (%s)', async (code, rule) => {
    expect(await ruleIds(code)).toContain(rule);
  });

  it('accepts token-based CSS', async () => {
    const css =
      '.a { color: var(--color-ink-primary); font-family: var(--font-mono); font: inherit; border-radius: var(--radius-card); border: 1px solid var(--color-hairline); }';
    expect(await ruleIds(css)).toEqual([]);
  });

  describe('the ported mockup stylesheet (founder directive 2026-12-14, T7 M-A1R)', () => {
    const MOCKUP = 'apps/web-public/src/mockup/landing.css';
    const raw =
      '.a { color: #C94408; background: rgba(11, 17, 32, 0.14); background-image: linear-gradient(90deg, #C94408, #FF8A3D); border-radius: 210px 210px 26px 26px; }';

    it('keeps its raw colours, gradients and radii, under apps/web-public/src/mockup/ only', async () => {
      expect(await ruleIds(raw, MOCKUP)).toEqual([]);
      expect(await ruleIds(raw, 'apps/web-public/src/styles/layout.module.css')).toEqual(
        expect.arrayContaining([
          'color-no-hex',
          'function-disallowed-list',
          'declaration-property-value-allowed-list',
        ]),
      );
    });

    it.each([
      ['.a { font-family: Arial, sans-serif; }', 'declaration-property-value-allowed-list'],
      ['.a { backdrop-filter: blur(8px); }', 'property-disallowed-list'],
      ['.a { background-image: url(data:image/png;base64,AAAA); }', 'function-url-scheme-allowed-list'],
    ])('still bans `%s` there (%s)', async (code, rule) => {
      expect(await ruleIds(code, MOCKUP)).toContain(rule);
    });
  });

  it('exempts only the vendored brand tokens from the raw-value bans', async () => {
    const { results } = await stylelint.lint({
      files: [join(ROOT, 'packages/ui-tokens/src/vendor/tokens.css')],
      configFile: join(ROOT, 'stylelint.config.mjs'),
    });
    expect(results.every((r) => r.ignored === true)).toBe(true);
  });
});
