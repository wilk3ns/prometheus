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
    // [T5-M-C][R2-L3] kysely has a non-owner negative control too: a domain file may never reach the query builder
    ['kysely', 'apps/core/src/modules/apps/domain', "import { sql } from 'kysely';\nexport const x = sql;\n"],
    // [T5-M-C][TC-9 H8] the independent ICAO oracle belongs to the test tree only
    ['mrz', 'apps/core/src/modules/vault/domain', "import { parse } from 'mrz';\nexport const x = parse;\n"],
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

describe('[T5-M-C][R2-L3] the frozen kysely exception list cannot grow', () => {
  const EXPECTED = [
    'audit',
    'deletion-audit',
    'orphan-intents',
    'reservation-healer',
    'resolution',
    'webhooks',
  ];

  it('names exactly the 6 settlement files and identity/app/ports.ts (R-T6.0 deletes them, nothing adds to them)', () => {
    const rules = readRules();
    const settlement = /modules\/commerce\/settlement\/\(([^)]*)\)\[\.\]ts\$/.exec(rules)?.[1];
    expect((settlement ?? '').split('|').sort()).toEqual([...EXPECTED].sort());
    expect(rules).toContain("'apps/core/src/modules/identity/app/ports[.]ts$)'");
    // the WHOLE owner list is pinned: any new prefix, file or alternation changes this literal and fails here
    const owner = /sdk: 'kysely'[\s\S]*?owner:([\s\S]*?)\},/.exec(rules)?.[1] ?? '';
    const flat = [...owner.matchAll(/'([^']*)'/g)].map((m) => m[1]).join('');
    expect(flat).toBe(
      '^(packages/db/(src|test)/|packages/ai/src/econ/kysely-|packages/ai/test/|apps/wiki-curator/src/persistence/|apps/wiki-curator/test/|apps/core/src/modules/[^/]+/infra/|apps/core/test/|' +
        'apps/core/src/modules/commerce/settlement/(audit|deletion-audit|orphan-intents|reservation-healer|resolution|webhooks)[.]ts$|' +
        'apps/core/src/modules/identity/app/ports[.]ts$)',
    );
  });

  it('a NEW file beside the six in commerce/settlement is refused (control: an enumerated one passes)', () => {
    const fresh = fixture(
      'apps/core/src/modules/commerce/settlement',
      'dc-fixture-new-settlement.ts',
      "import { sql } from 'kysely';\nexport const x = sql;\n",
    );
    const bad = cruise(fresh);
    expect(bad.status).not.toBe(0);
    expect(bad.out).toContain('vendor-sdk-confined:kysely');
    expect(cruise(join(ROOT, 'apps/core/src/modules/commerce/settlement/audit.ts')).out).not.toContain(
      'vendor-sdk-confined',
    );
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

describe('[T5-M-C][TC-14 MEDIUM-5] the air-gap rules of the doc-sandbox are live: each fixture fails, the real files pass (control)', () => {
  it.each([
    [
      'pg',
      'apps/doc-sandbox/src',
      "import pg from 'pg';\nexport const x = pg;\n",
      'doc-sandbox-is-air-gapped-code',
    ],
    [
      'kernel',
      'apps/doc-sandbox/src',
      "import { type IdGen } from '../../../packages/kernel/src/index.js';\nexport type X = IdGen;\n",
      'doc-sandbox-is-air-gapped-code',
    ],
    [
      'core-imports-sandbox',
      'apps/core/src',
      "import { MAX_INPUT_BYTES } from '../../doc-sandbox/src/job.js';\nexport const x = MAX_INPUT_BYTES;\n",
      'nothing-imports-doc-sandbox',
    ],
  ])('%s', (name, dir, source, rule) => {
    const result = cruise(fixture(dir, `dc-fixture-${name}.ts`, source));
    expect(result.status).not.toBe(0);
    expect(result.out).toContain(rule);
  });

  it('CONTROL: the real sandbox sources and the core client of the sandbox pass both rules', () => {
    for (const real of [
      'apps/doc-sandbox/src/server.ts',
      'apps/doc-sandbox/src/job.ts',
      'packages/infra-adapters/sandbox/http-sandbox-client.ts',
    ]) {
      const result = cruise(join(ROOT, real));
      expect(result.out).not.toContain('doc-sandbox-is-air-gapped-code');
      expect(result.out).not.toContain('nothing-imports-doc-sandbox');
    }
  });
});
