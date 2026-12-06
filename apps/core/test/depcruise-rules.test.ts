import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * [T5-M-B][TECH_CONSULT-12 HIGH-3] the module-boundary linter proves it can FAIL. `lint:deps` reported 0 violations while the
 * vendor-confinement rules were inert: an unanchored `exclude: dist` dropped every edge into a vendor package whose types
 * resolve to `node_modules/<sdk>/dist/*.d.ts` (kysely, hono, jose, @dbos-inc, @azure, @google/genai). Each fixture below is a
 * NON-owner module importing an SDK; depcruise must exit non-zero naming the rule. The paired control is the real owner file,
 * which must pass, so a rule that fires on everything would not pass either.
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const BIN = join(ROOT, 'node_modules', 'dependency-cruiser', 'bin', 'dependency-cruiser.mjs');

const cruise = (file: string): { status: number; out: string } => {
  const r = spawnSync(
    process.execPath,
    [
      BIN,
      '--config',
      '.dependency-cruiser.cjs',
      '--output-type',
      'err',
      relative(ROOT, file).split(sep).join('/'),
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
};

const made: string[] = [];
function fixture(dir: string, name: string, source: string): string {
  const folder = join(ROOT, dir);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, name);
  writeFileSync(file, source);
  made.push(file);
  return file;
}
afterAll(() => {
  for (const f of made) rmSync(f, { force: true });
});

describe('[T5-M-B][HIGH-3] vendor-sdk-confined rules are live: a non-owner import of the SDK exits non-zero', () => {
  it.each([
    ['@dbos-inc', 'apps/core/test', "import { DBOS } from '@dbos-inc/dbos-sdk';\nexport const x = DBOS;\n"],
    ['stripe', 'packages/infra-adapters/test', "import Stripe from 'stripe';\nexport const x = Stripe;\n"],
    [
      '@azure',
      'packages/infra-adapters/test',
      "import { BlobServiceClient } from '@azure/storage-blob';\nexport const x = BlobServiceClient;\n",
    ],
    ['hono', 'apps/core/src/composition', "import { Hono } from 'hono';\nexport const x = Hono;\n"],
    ['jose', 'apps/core/test', "import { SignJWT } from 'jose';\nexport const x = SignJWT;\n"],
  ])('%s', (sdk, dir, source) => {
    const result = cruise(fixture(dir, `dc-fixture-${sdk.replace(/\W/g, '')}.ts`, source));
    expect(result.status).not.toBe(0);
    expect(result.out).toContain(`vendor-sdk-confined:${sdk}`);
  });

  it('CONTROL: the owner of each SDK passes (the allowlist names the real files)', () => {
    for (const owner of [
      'apps/core/src/modules/apps/infra/dbos-blueprint.ts',
      'apps/core/src/durable/dbos.ts',
      'packages/infra-adapters/stripe/stripe-payments.ts',
    ]) {
      const result = cruise(join(ROOT, owner));
      expect(result.out).not.toContain('vendor-sdk-confined');
    }
  });

  it('the former owner list is gone: commerce-workflows.ts does not exist and is not allowlisted', () => {
    const rules = readRules();
    expect(rules).not.toContain('commerce-workflows');
    expect(rules).toContain('modules/apps/infra/dbos-blueprint');
  });
});

describe("[T5-M-B][LOW-1] an app/ layer may not import its own module's infra/", () => {
  it('a fixture in modules/apps/app importing ../infra/ fails; the real app/ files pass', () => {
    const file = fixture(
      'apps/core/src/modules/apps/app',
      'dc-fixture-app-imports-infra.ts',
      "import { KyselyBlueprintStore } from '../infra/kysely-blueprint-store.js';\nexport const x = KyselyBlueprintStore;\n",
    );
    const bad = cruise(file);
    expect(bad.status).not.toBe(0);
    expect(bad.out).toContain('core-app-layer-never-imports-infra');
    expect(cruise(join(ROOT, 'apps/core/src/modules/apps/app/resolve-blueprint.ts')).status).toBe(0);
  });
});

function readRules(): string {
  return readFileSync(join(ROOT, '.dependency-cruiser.cjs'), 'utf8');
}
