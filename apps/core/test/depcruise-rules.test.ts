import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { lazySandbox } from './support/depcruise-sandbox.js';

// each case spawns dependency-cruiser over a growing module graph: the default 5 s is a load-dependent flake
vi.setConfig({ testTimeout: 120_000 });

/**
 * [T5-M-B][TECH_CONSULT-12 HIGH-3] the module-boundary linter proves it can FAIL. `lint:deps` reported 0 violations while the
 * vendor-confinement rules were inert: an unanchored `exclude: dist` dropped every edge into a vendor package whose types
 * resolve to `node_modules/<sdk>/dist/*.d.ts` (kysely, hono, jose, @dbos-inc, @azure, @google/genai). Each fixture below is a
 * NON-owner module importing an SDK; depcruise must exit non-zero naming the rule. The paired control is the real owner file,
 * which must pass, so a rule that fires on everything would not pass either.
 */
/** the repository, read-only here: the rules and the dependency-cruiser binary */
const REAL_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
/**
 * R1 HIGH-2b: every fixture is planted in, and every control cruised in, a PRIVATE COPY of the tree under the OS temp folder (see support/depcruise-sandbox.ts). A fixture used to be written
 * into the real `apps/core/src`, where t8-vendor-ports-l0 scanned it at the same moment (CI run 49944874756) and where a parallel build could pick it up.
 */
const sandbox = lazySandbox(REAL_ROOT);
/** the sandbox's root; reading it creates the copy (a file whose tests are filtered out never makes one) */
const root = (): string => sandbox.root;

const cruise = (file: string): { status: number; out: string } => sandbox.cruise(file);

function fixture(dir: string, name: string, source: string): string {
  return sandbox.plant(dir, name, source);
}
afterAll(() => {
  sandbox.dispose();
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
    // [T8 P16] of the secrets package only the Key Vault reader may load the SDK
    [
      '@azure',
      'packages/secrets-file/src',
      "import { ManagedIdentityCredential } from '@azure/identity';\nexport const x = ManagedIdentityCredential;\n",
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
      const result = cruise(join(root(), owner));
      expect(result.out).not.toContain('vendor-sdk-confined');
    }
  });

  it('the former owner list is gone: commerce-workflows.ts does not exist and is not allowlisted', () => {
    const rules = readRules();
    expect(rules).not.toContain('commerce-workflows');
    expect(rules).toContain('modules/apps/infra/dbos-blueprint');
  });
});

describe('[T6-G1][R-T6.0] the kysely exception list is gone (superseded: [T5-M-C][R2-L3] pinned its six + one entries)', () => {
  it('the kysely owner list names NO settlement file and NO identity/app file: only infra/ folders, db, ai econ, curator persistence and tests', () => {
    const rules = readRules();
    expect(rules).not.toContain('commerce/settlement/(');
    expect(rules).not.toContain('identity/app/ports');
    // the WHOLE owner list is pinned: any new prefix, file or alternation changes this literal and fails here
    const owner = /sdk: 'kysely'[\s\S]*?owner:([\s\S]*?)\},/.exec(rules)?.[1] ?? '';
    const flat = [...owner.matchAll(/'([^']*)'/g)].map((m) => m[1]).join('');
    expect(flat).toBe(
      '^(packages/db/(src|test)/|packages/ai/src/econ/kysely-|packages/ai/test/|apps/wiki-curator/src/persistence/|apps/wiki-curator/test/|apps/core/src/modules/[^/]+/infra/|apps/core/test/)',
    );
  });

  it('a kysely import in ANY commerce/settlement file is refused (control: the six refactored orchestrators are clean)', () => {
    const fresh = fixture(
      'apps/core/src/modules/commerce/settlement',
      'dc-fixture-new-settlement.ts',
      "import { sql } from 'kysely';\nexport const x = sql;\n",
    );
    const bad = cruise(fresh);
    expect(bad.status).not.toBe(0);
    expect(bad.out).toContain('vendor-sdk-confined:kysely');
    expect(cruise(join(root(), 'apps/core/src/modules/commerce/settlement/audit.ts')).out).not.toContain(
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
    expect(cruise(join(root(), 'apps/core/src/modules/apps/app/resolve-blueprint.ts')).status).toBe(0);
  });
});

describe('[T6-M-A1][architect A-3/L-1/L-4] settlement orchestrators and the durable funnel have live boundary rules', () => {
  it('an orchestrator importing a Kysely settlement store fails; the real orchestrators and the composition-side factory pass', () => {
    const bad = cruise(
      fixture(
        'apps/core/src/modules/commerce/settlement',
        'dc-fixture-orchestrator-infra.ts',
        "import { KyselyAuditStore } from '../infra/settlement/kysely-audit-store.js';\nexport const x = KyselyAuditStore;\n",
      ),
    );
    expect(bad.status).not.toBe(0);
    expect(bad.out).toContain('settlement-orchestrators-never-import-infra-settlement');
    for (const real of ['audit', 'orphan-intents', 'reservation-healer', 'resolution', 'webhooks'])
      expect(cruise(join(root(), `apps/core/src/modules/commerce/settlement/${real}.ts`)).status, real).toBe(
        0,
      );
    expect(cruise(join(root(), 'apps/core/src/composition/commerce.ts')).status).toBe(0);
  }, 120_000);

  it('src/durable importing a module, the composition or http fails; the real durable files pass', () => {
    const bad = cruise(
      fixture(
        'apps/core/src/durable',
        'dc-fixture-durable-imports-module.ts',
        "import { AccountErasureService } from '../modules/commerce/index.js';\nexport const x = AccountErasureService;\n",
      ),
    );
    expect(bad.status).not.toBe(0);
    expect(bad.out).toContain('durable-is-leaf');
    for (const real of ['dbos', 'durable-types', 'errors', 'keys'])
      expect(cruise(join(root(), `apps/core/src/durable/${real}.ts`)).status, real).toBe(0);
  }, 120_000);

  it('the commerce erasure service has no named exception left in core-app-layer-never-imports-infra', () => {
    expect(readRules()).not.toContain('erasure-service');
  });
});

function readRules(): string {
  return readFileSync(join(root(), '.dependency-cruiser.cjs'), 'utf8');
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
      const result = cruise(join(root(), real));
      expect(result.out).not.toContain('doc-sandbox-is-air-gapped-code');
      expect(result.out).not.toContain('nothing-imports-doc-sandbox');
    }
  });
});

describe('[T6-M-A1c][TC-26 sections 1-2] msg imports no module; the mail transport has an exact importer list', () => {
  it('a msg file importing another module fails msg-never-imports-modules; the real msg files pass (control)', () => {
    const bad = cruise(
      fixture(
        'apps/core/src/modules/msg/app',
        'dc-fixture-msg-imports-commerce.ts',
        "import { receiptRenderers } from '../../commerce/index.js';\nexport const x = receiptRenderers;\n",
      ),
    );
    expect(bad.status).not.toBe(0);
    expect(bad.out).toContain('msg-never-imports-modules');
    for (const real of ['app/outbox-service', 'app/templates', 'infra/kysely-outbox-store', 'index'])
      expect(cruise(join(root(), `apps/core/src/modules/msg/${real}.ts`)).out, real).not.toContain(
        'msg-never-imports-modules',
      );
  }, 120_000);

  it.each([
    ['commerce', 'apps/core/src/modules/commerce/app'],
    ['apps', 'apps/core/src/modules/apps/app'],
    ['identity-other-file', 'apps/core/src/modules/identity/app'],
    ['http', 'apps/core/src/http'],
  ])(
    '%s importing @prometheus/infra-ports/mail fails mail-transport-importers',
    (name, dir) => {
      const bad = cruise(
        fixture(
          dir,
          `dc-fixture-mail-${name}.ts`,
          "import type { MailTransportPort } from '@prometheus/infra-ports/mail';\nexport type X = MailTransportPort;\n",
        ),
      );
      expect(bad.status).not.toBe(0);
      expect(bad.out).toContain('mail-transport-importers');
    },
    120_000,
  );

  it('CONTROL: the named importers pass the rule, and receipts.ts, checkout-service.ts and l0-guard.ts name the transport nowhere', () => {
    for (const real of [
      'apps/core/src/modules/msg/app/outbox-service.ts',
      'apps/core/src/modules/identity/app/auth-service.ts',
      'apps/core/src/composition/adapters.ts',
      'packages/infra-adapters/mail/resend.ts',
    ])
      expect(cruise(join(root(), real)).out, real).not.toContain('mail-transport-importers');
    for (const file of [
      'modules/commerce/settlement/receipts.ts',
      'modules/commerce/app/checkout-service.ts',
      'modules/commerce/infra/l0-guard.ts',
    ])
      expect(readFileSync(join(root(), 'apps/core/src', file), 'utf8'), file).not.toMatch(
        /MailTransportPort|MailDeliveryError/,
      );
  }, 120_000);

  it.each([
    ['commerce', 'apps/core/src/modules/commerce/app'],
    ['identity', 'apps/core/src/modules/identity/app'],
    ['ops', 'apps/core/src/modules/ops/app'],
    ['http', 'apps/core/src/http'],
  ])(
    '[T6-M-A2] %s importing @prometheus/infra-ports/telegram fails telegram-port-importers',
    (name, dir) => {
      const bad = cruise(
        fixture(
          dir,
          `dc-fixture-telegram-${name}.ts`,
          "import type { TelegramPort } from '@prometheus/infra-ports/telegram';\nexport type X = TelegramPort;\n",
        ),
      );
      expect(bad.status).not.toBe(0);
      expect(bad.out).toContain('telegram-port-importers');
    },
    120_000,
  );

  it('[T6-M-A2] CONTROL: the named importers pass the rule, and the production composition reaches neither the local adapters nor the fake', () => {
    for (const real of [
      'apps/core/src/modules/msg/app/telegram-service.ts',
      'apps/core/src/composition/adapters.ts',
      'packages/infra-adapters/telegram/bot-api.ts',
      'packages/infra-adapters/local/telegram-fake.ts',
    ])
      expect(cruise(join(root(), real)).out, real).not.toContain('telegram-port-importers');
    const prod = cruise(join(root(), 'apps/core/src/composition/prod.ts'));
    expect(prod.status).toBe(0);
    expect(prod.out).not.toContain('prod-composition-never-local');
    expect(readFileSync(join(root(), 'apps/core/src/composition/prod.ts'), 'utf8')).not.toMatch(
      /TelegramFake|telegram-fake|from '@prometheus\/infra-adapters\/local'/,
    );
  }, 120_000);

  it('the barrel of infra-ports no longer exports the transport', () => {
    expect(readFileSync(join(root(), 'packages/infra-ports/src/index.ts'), 'utf8')).not.toMatch(
      /mail-transport|MailTransportPort/,
    );
  });
});

describe('[T6-M-B2-C1][architect L-5][FIN-FB-01] the feedback engine spends nothing: a rule, not only an integration test', () => {
  it('a fb file importing the AI package (router, economics port, ledger stores) fails fb-spends-nothing; the real fb files pass (control)', () => {
    for (const [name, source] of [
      ['router', "import { ModelRouter } from '@prometheus/ai';\nexport const x = ModelRouter;\n"],
      [
        'econ-store',
        "import { KyselyEconomics } from '../../../../../../packages/ai/src/econ/kysely-economics.js';\nexport const x = KyselyEconomics;\n",
      ],
    ] as const) {
      const bad = cruise(fixture('apps/core/src/modules/fb/app', `dc-fixture-fb-${name}.ts`, source));
      expect(bad.status, bad.out).not.toBe(0);
      expect(bad.out).toContain('fb-spends-nothing');
    }
    for (const real of [
      'apps/core/src/modules/fb/index.ts',
      'apps/core/src/modules/fb/app/feedback-service.ts',
      'apps/core/src/modules/fb/infra/kysely-feedback-store.ts',
    ])
      expect(cruise(join(root(), real)).out).not.toContain('fb-spends-nothing');
  });
});

describe('[T6-M-C1][reviewer N-b] the test-only adapters are unreachable from shipped code', () => {
  it('a composition file importing infra-adapters/testing fails; the same import from a test passes', () => {
    const source =
      "import { SoftAuthenticator } from '@prometheus/infra-adapters/testing';\nexport const x = SoftAuthenticator;\n";
    const bad = cruise(fixture('apps/core/src/composition', 'dc-fixture-imports-testing.ts', source));
    expect(bad.status).not.toBe(0);
    expect(bad.out).toContain('shipped-code-never-testing');
    expect(cruise(fixture('apps/core/test', 'dc-fixture-test-imports-testing.ts', source)).out).not.toContain(
      'shipped-code-never-testing',
    );
  });
});

describe('[T6-M-C2a][architect C2a-6] admin-http-never-db and prod-composition-never-local can FAIL', () => {
  it('a modules/admin/http file importing { runTx } from @prometheus/db is refused (the rule is not vacuous); the real http files pass', () => {
    const bad = cruise(
      fixture(
        'apps/core/src/modules/admin/http',
        'dc-fixture-http-opens-tx.ts',
        "import { runTx } from '@prometheus/db';\nexport const x = runTx;\n",
      ),
    );
    expect(bad.status, bad.out).not.toBe(0);
    expect(bad.out).toContain('admin-http-never-db');
    for (const real of ['admin-route-table.ts', 'routes.ts'])
      expect(cruise(join(root(), 'apps/core/src/modules/admin/http', real)).out).not.toContain(
        'admin-http-never-db',
      );
  });

  it("the production and ops-api compositions can reach no local adapter: a composition file importing infra-adapters/local is refused under the rule with the real `to` side, and the rule's `from` names exactly prod.ts and ops-api.ts", () => {
    const rule = readRulesObject().find((r) => r.name === 'prod-composition-never-local');
    expect(rule?.from.path).toBe('^apps/core/src/composition/(prod|ops-api)[.]ts$');
    for (const f of ['apps/core/src/composition/prod.ts', 'apps/core/src/composition/ops-api.ts'])
      expect(new RegExp(rule?.from.path ?? '^$').test(f), f).toBe(true);
    // a stand-in for ops-api.ts (the file itself must not be edited by a test): the same rule, its `from` widened to the fixture, `to` untouched
    const standIn = fixture(
      'apps/core/src/composition',
      'dc-fixture-ops-composition.ts',
      "import { LocalEdgeContext } from '@prometheus/infra-adapters/local';\nexport const x = LocalEdgeContext;\n",
    );
    const config = join(root(), 'dc-fixture-config.cjs');
    writeFileSync(
      config,
      `const base = require(${JSON.stringify(join(root(), '.dependency-cruiser.cjs'))});
module.exports = { ...base, forbidden: base.forbidden.map((r) => r.name === 'prod-composition-never-local'
  ? { ...r, from: { path: '^apps/core/src/composition/dc-fixture-ops-composition[.]ts$' } } : r) };`,
    );
    const r = sandbox.cruise(standIn, config);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain('prod-composition-never-local');
    // CONTROL: the real ops-api composition passes
    expect(cruise(join(root(), 'apps/core/src/composition/ops-api.ts')).out).not.toContain(
      'prod-composition-never-local',
    );
  });
});

describe('[ADR-S-T8-02][F-26] the S3 and SMTP SDK owners moved with the code, and the old owners are no longer owners', () => {
  it.each([
    [
      '@aws-sdk',
      'packages/infra-adapters/test',
      "import { S3Client } from '@aws-sdk/client-s3';\nexport const x = S3Client;\n",
    ],
    [
      '@aws-sdk',
      'packages/infra-adapters/local',
      "import { S3Client } from '@aws-sdk/client-s3';\nexport const x = S3Client;\n",
    ],
    [
      'nodemailer',
      'packages/infra-adapters/test',
      "import { createTransport } from 'nodemailer';\nexport const x = createTransport;\n",
    ],
    [
      'nodemailer',
      'packages/infra-adapters/local',
      "import { createTransport } from 'nodemailer';\nexport const x = createTransport;\n",
    ],
    [
      'nodemailer',
      'packages/infra-adapters/smtp',
      "import { createTransport } from 'nodemailer';\nexport const x = createTransport;\n",
    ],
  ])('%s imported from a non-owner file in %s fails vendor-sdk-confined', (sdk, dir, source) => {
    const result = cruise(fixture(dir, `dc-fixture-owner-${sdk.replace(/\W/g, '')}.ts`, source));
    expect(result.status, result.out).not.toBe(0);
    expect(result.out).toContain(`vendor-sdk-confined:${sdk}`);
  });

  it('CONTROL: the new owners pass, and the thin local re-exports (which import no SDK) pass too', () => {
    for (const owner of [
      'packages/infra-adapters/s3-vault/s3-client.ts',
      'packages/infra-adapters/s3-vault/s3-vault-store.ts',
      'packages/infra-adapters/s3-vault/s3-blob-store.ts',
      'packages/infra-adapters/smtp/smtp-mail.ts',
      'packages/infra-adapters/local/s3-vault-store.ts',
      'packages/infra-adapters/local/smtp-mail.ts',
    ])
      expect(cruise(join(root(), owner)).out, owner).not.toContain('vendor-sdk-confined');
  });
});

describe('[ADR-S-T8-01][F-12] prod-entry-never-local can FAIL', () => {
  it('the rule names the production entries, and neither the dev entries nor the retired rehearsal entry (A1 H-1: rehearsal runs the production images)', () => {
    const rule = readRulesObject().find((r) => r.name === 'prod-entry-never-local');
    const from = new RegExp(rule?.from.path ?? '^$');
    for (const entry of [
      'apps/core/src/server-prod.ts',
      'apps/core/src/ops-server-prod.ts',
      'apps/wiki-curator/src/curator-server-prod.ts',
      'apps/core/src/prod-dc-fixture-entry.ts',
    ])
      expect(from.test(entry), entry).toBe(true);
    for (const dev of [
      'apps/core/src/server.ts',
      'apps/core/src/ops-server.ts',
      'apps/core/src/composition/dev.ts',
      'apps/core/src/rehearsal/server-rehearsal.ts',
    ])
      expect(from.test(dev), dev).toBe(false);
  });

  it('an entry that imports a local adapter, or reaches one transitively through the dev composition, is refused; an entry on the production adapters passes', () => {
    const direct = cruise(
      fixture(
        'apps/core/src',
        'prod-dc-fixture-entry-direct.ts',
        "import { LocalEdgeContext } from '@prometheus/infra-adapters/local';\nexport const x = LocalEdgeContext;\n",
      ),
    );
    expect(direct.status, direct.out).not.toBe(0);
    expect(direct.out).toContain('prod-entry-never-local');
    const transitive = cruise(
      fixture(
        'apps/core/src',
        'prod-dc-fixture-entry-transitive.ts',
        "import { openDevRuntime } from './composition/dev.js';\nexport const x = openDevRuntime;\n",
      ),
    );
    expect(transitive.status, transitive.out).not.toBe(0);
    expect(transitive.out).toContain('prod-entry-never-local');
    const clean = cruise(
      fixture(
        'apps/core/src',
        'prod-dc-fixture-entry-clean.ts',
        "import { S3VaultBlobStore } from '@prometheus/infra-adapters/s3-vault';\nimport { FileSecretsAdapter } from '@prometheus/infra-adapters/file-secrets';\nexport const x = [S3VaultBlobStore, FileSecretsAdapter];\n",
      ),
    );
    expect(clean.out).not.toContain('prod-entry-never-local');
  }, 120_000);

  it('[R1 H-1 residual] a production entry that passes the dev no-op boot checks is refused (omitting the parameter does not compile; this is the other way out)', () => {
    const r = cruise(
      fixture(
        'apps/core/src',
        'prod-dc-fixture-entry-noboot.ts',
        "import { noBootChecks } from './composition/dev-boot-checks.js';\nexport const x = noBootChecks;\n",
      ),
    );
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain('prod-entry-never-local');
    for (const real of ['apps/core/src/server-prod.ts', 'apps/core/src/ops-server-prod.ts'])
      expect(cruise(join(root(), real)).out, real).not.toContain('prod-entry-never-local');
  }, 120_000);

  it('a production fixture that imports the dev-test config loader (@prometheus/config/dev) is refused (ruling P4/P5 s3)', () => {
    const r = cruise(
      fixture(
        'apps/core/src',
        'prod-dc-fixture-entry-devcore.ts',
        "import { loadCoreConfig } from '@prometheus/config/dev';\nexport const x = loadCoreConfig;\n",
      ),
    );
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain('prod-entry-never-local');
  }, 120_000);

  it('[R1 M-1] the migrate image is under the rule: a migrate source that imports a local adapter is refused, and the real migrate entry passes', () => {
    const bad = cruise(
      fixture(
        'apps/migrate/src',
        'dc-fixture-migrate-local.ts',
        "import { LocalEdgeContext } from '@prometheus/infra-adapters/local';\nexport const x = LocalEdgeContext;\n",
      ),
    );
    expect(bad.status, bad.out).not.toBe(0);
    expect(bad.out).toContain('prod-entry-never-local');
    const real = cruise(join(root(), 'apps/migrate/src/main.ts'));
    expect(real.out).not.toContain('prod-entry-never-local');
    expect(real.status, real.out).toBe(0);
  }, 120_000);

  it('the real production entries (server-prod, ops-server-prod) pass it: nothing local is reachable from them', () => {
    for (const entry of ['apps/core/src/server-prod.ts', 'apps/core/src/ops-server-prod.ts']) {
      const real = cruise(join(root(), entry));
      expect(real.out, entry).not.toContain('prod-entry-never-local');
      expect(real.status, real.out).toBe(0);
    }
  }, 120_000);
});

describe('[ADR-S-T8-14][G-2] http-never-own-infra can FAIL', () => {
  it("a module's http/ file importing its own infra/ is refused; importing another module's index, and the real http files, pass", () => {
    const bad = cruise(
      fixture(
        'apps/core/src/modules/commerce/http',
        'dc-fixture-http-own-infra.ts',
        "import { directRowLocks } from '../infra/row-locks.js';\nexport const x = directRowLocks;\n",
      ),
    );
    expect(bad.status, bad.out).not.toBe(0);
    expect(bad.out).toContain('http-never-own-infra');
    expect(cruise(join(root(), 'apps/core/src/modules/commerce/http/routes.ts')).out).not.toContain(
      'http-never-own-infra',
    );
  });
});

describe('[ADR-S-T8-14][G-3] api-client-contracts-type-only can FAIL', () => {
  it('an api-client source file value-importing @prometheus/contracts is refused; a type-only import and the real sources pass', () => {
    const bad = cruise(
      fixture(
        'packages/api-client/src',
        'dc-fixture-value-import.ts',
        "import { ProblemDetails } from '@prometheus/contracts';\nexport const x = ProblemDetails;\n",
      ),
    );
    expect(bad.status, bad.out).not.toBe(0);
    expect(bad.out).toContain('api-client-contracts-type-only');
    const ok = cruise(
      fixture(
        'packages/api-client/src',
        'dc-fixture-type-import.ts',
        "import type { ProblemDetails } from '@prometheus/contracts';\nexport type X = ProblemDetails;\n",
      ),
    );
    expect(ok.out).not.toContain('api-client-contracts-type-only');
    expect(cruise(join(root(), 'packages/api-client/src/problem.ts')).out).not.toContain(
      'api-client-contracts-type-only',
    );
  });
});

interface DepcruiseRule {
  readonly name: string;
  readonly from: { readonly path: string };
}
function readRulesObject(): readonly DepcruiseRule[] {
  const loaded = createRequire(import.meta.url)(join(root(), '.dependency-cruiser.cjs')) as {
    forbidden: readonly { name: string; from: { path?: string } }[];
  };
  return loaded.forbidden.map((r) => ({ name: r.name, from: { path: r.from.path ?? '' } }));
}

describe('[R1 S-5] the boundaries of web-ssr, edge, migrate, serve and secrets-file can FAIL', () => {
  it.each([
    [
      'web-ssr-db',
      'apps/web-ssr/src',
      "export { connectAs } from '../../../packages/db/src/index.js';\n",
      'web-ssr-boundary',
    ],
    [
      'web-ssr-core',
      'apps/web-ssr/test',
      "export * from '../../core/src/bootstrap.js';\n",
      'web-ssr-boundary',
    ],
    [
      'edge-db',
      'apps/edge/src',
      "export { connectAs } from '../../../packages/db/src/index.js';\n",
      'edge-boundary',
    ],
    ['edge-core', 'apps/edge/src', "export * from '../../core/src/bootstrap.js';\n", 'edge-boundary'],
    [
      'migrate-core',
      'apps/migrate/src',
      "export * from '../../core/src/bootstrap.js';\n",
      'migrate-boundary',
    ],
    [
      'migrate-ai',
      'apps/migrate/src',
      "export * from '../../../packages/ai/src/index.js';\n",
      'migrate-boundary',
    ],
    [
      'edge-web',
      'apps/edge/src',
      "export * from '../../web-app/src/main.js';\n",
      'backend-never-imports-web',
    ],
    [
      'migrate-web',
      'apps/migrate/src',
      "export * from '../../web-ops/src/main.js';\n",
      'backend-never-imports-web',
    ],
    [
      'serve-web',
      'packages/serve/src',
      "export * from '../../ui-tokens/src/index.js';\n",
      'backend-never-imports-web',
    ],
    [
      'secrets-file-web',
      'packages/secrets-file/src',
      "export * from '../../api-client/src/index.js';\n",
      'backend-never-imports-web',
    ],
    ['serve-config', 'packages/serve/src', "export * from '../../config/src/index.js';\n", 'serve-is-a-leaf'],
    [
      'boot-contracts',
      'packages/boot/src',
      "export * from '../../contracts/src/index.js';\n",
      'boot-is-a-leaf',
    ],
    [
      'boot-importer',
      'apps/core/src/modules/ops/app',
      "export * from '../../../../../../packages/boot/src/index.js';\n",
      'boot-only-from-entries-and-compositions',
    ],
    [
      'deploy-module',
      'deploy/selfhost/cli',
      "export * from '../../../apps/core/src/modules/commerce/index.js';\n",
      'deploy-never-imports-app-modules',
    ],
    [
      'secrets-file-db',
      'packages/secrets-file/src',
      "export * from '../../db/src/index.js';\n",
      'secrets-file-is-a-leaf',
    ],
    [
      'erasures-export-config',
      'packages/erasures-export/src',
      "export * from '../../config/src/index.js';\n",
      'erasures-export-is-a-leaf',
    ],
  ])('%s (planted in %s) is refused by the boundary rule', (name, dir, source, rule) => {
    const result = cruise(fixture(dir, `dc-fixture-s5-${name}.ts`, source));
    expect(result.status, result.out).not.toBe(0);
    expect(result.out).toContain(rule);
  });

  it('CONTROL: the real entries of the five pass all of these rules, and the web-ssr may import what it uses', () => {
    for (const real of [
      'apps/web-ssr/src/main.ts',
      'apps/web-ssr/src/server.ts',
      'apps/web-ssr/src/config.ts',
      'apps/edge/src/main.ts',
      'apps/edge/src/web-root.ts',
      'apps/edge/test/web-root.test.ts',
      'apps/migrate/src/main.ts',
      'packages/serve/src/index.ts',
      'packages/secrets-file/src/index.ts',
      'packages/boot/src/index.ts',
      'packages/erasures-export/src/index.ts',
      'apps/core/src/prod-restore-replay.ts',
      'apps/core/src/prod-erasures-export.ts',
      'apps/wiki-curator/src/composition/prod.ts',
      'deploy/selfhost/cli/backup/replay.ts',
    ]) {
      const result = cruise(join(root(), real));
      expect(result.status, `${real}: ${result.out}`).toBe(0);
    }
  });
});

describe('[R1 HIGH-2b] fixtures live in a private copy of the tree and are never visible from the repository', () => {
  it('a planted fixture exists in the copy only: not under the repository root, not in `git status` of the repository, and the copy is not inside the repository', () => {
    expect(relative(REAL_ROOT, root()).startsWith('..')).toBe(true);
    const planted = fixture('apps/core/src', 'dc-fixture-isolation-probe.ts', 'export const x = 1;\n');
    try {
      expect(existsSync(planted)).toBe(true);
      expect(existsSync(join(REAL_ROOT, 'apps/core/src/dc-fixture-isolation-probe.ts'))).toBe(false);
      const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], {
        cwd: REAL_ROOT,
        encoding: 'utf8',
      }).stdout;
      expect(status).not.toContain('dc-fixture');
    } finally {
      rmSync(planted, { force: true });
    }
  });

  it("the copy's workspace links point into the copy, never at the real package", () => {
    const link = realpathSync(join(root(), 'apps/core/node_modules/@prometheus/kernel'));
    expect(link).toBe(realpathSync(join(root(), 'packages/kernel')));
    expect(link).not.toBe(realpathSync(join(REAL_ROOT, 'packages/kernel')));
  });
});

describe('[T8 P6-5] the curator production composition and entry never reach the dev composition or a local adapter', () => {
  it.each([
    ['composition/prod', 'apps/wiki-curator/src/composition', 'prod-dc-fixture-curator-local.ts'],
    ['the production entry', 'apps/wiki-curator/src', 'prod-dc-fixture-curator.ts'],
  ])('%s importing the dev composition fails', (_what, dir, name) => {
    const path = dir.endsWith('composition') ? './dev.js' : './composition/dev.js';
    const source = `import { openRuntime } from '${path}';\nexport const x = openRuntime;\n`;
    const result = cruise(fixture(dir, name, source));
    expect(result.status).not.toBe(0);
    expect(result.out).toContain(
      dir.endsWith('composition') ? 'curator-prod-composition-never-local' : 'prod-entry-never-local',
    );
  });

  it('CONTROL: the real production entry and composition pass', () => {
    for (const real of ['curator-server-prod.ts', 'composition/prod.ts', 'bootstrap.ts'])
      expect(cruise(join(root(), `apps/wiki-curator/src/${real}`)).status, real).toBe(0);
  });
});
