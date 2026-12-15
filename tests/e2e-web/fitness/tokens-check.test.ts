// Failing controls of `pnpm tokens:check` (ADR-S-T7-05): one changed byte, or a missing file, in a copy of the vendored brand files fails.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkTokens } from '../../../scripts/tokens-check.mjs';

const VENDOR = join(import.meta.dirname, '../../../packages/ui-tokens/src/vendor');
const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
const quiet = (): void => undefined;
const scratch: string[] = [];

function copyOfVendor(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tokens-check-'));
  scratch.push(dir);
  cpSync(VENDOR, dir, { recursive: true });
  return dir;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('tokens:check (ADR-S-T7-05)', () => {
  it('passes on the vendored files', () => {
    expect(checkTokens({ vaultDir: null, log: quiet })).toEqual([]);
  });

  it('fails when one byte of tokens.css changes (a CRLF conversion is enough)', () => {
    const dir = copyOfVendor();
    const css = readFileSync(join(dir, 'tokens.css'), 'utf8');
    writeFileSync(join(dir, 'tokens.css'), css.replace('\n', '\r\n'));
    expect(checkTokens({ vendorDir: dir, vaultDir: null, log: quiet })).toEqual([
      expect.stringMatching(/^tokens\.css: sha256 /),
    ]);
  });

  it('fails when a vendored file is missing', () => {
    const dir = copyOfVendor();
    rmSync(join(dir, 'logos/prometheus-favicon.svg'));
    expect(checkTokens({ vendorDir: dir, vaultDir: null, log: quiet })).toEqual([
      expect.stringMatching(/^logos\/prometheus-favicon\.svg: missing/),
    ]);
  });

  it.skipIf(VAULT === undefined)('matches the vault pin byte for byte (needs PROMETHEUS_VAULT_DIR)', () => {
    expect(checkTokens({ vaultDir: VAULT ?? null, log: quiet })).toEqual([]);
  });

  it.skipIf(VAULT === undefined)(
    'reports a changed byte against the vault pin too (needs PROMETHEUS_VAULT_DIR)',
    () => {
      const dir = copyOfVendor();
      writeFileSync(join(dir, 'tokens.json'), `${readFileSync(join(dir, 'tokens.json'), 'utf8')} `);
      expect(checkTokens({ vendorDir: dir, vaultDir: VAULT ?? null, log: quiet })).toEqual([
        expect.stringMatching(/^tokens\.json: sha256 /),
        'tokens.json: differs from vault 48798e0:brand/tokens.json',
      ]);
    },
  );
});
