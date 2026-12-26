// ADR-S-T8-09: the environment each Azure module gives its process is one the process ACCEPTS. The names are read from the modules (`mode_facts` of the root and `env` of the module), given a value of the
// right shape here, and handed to the real loaders; the control drops each name in turn. A variable an app starts to require, or a name misspelt in a module, fails here instead of in a crash loop.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  loadOpsApiConfig,
  loadProdCoreConfig,
  loadProdCuratorConfig,
} from '../../packages/config/src/index.ts';
import { loadWebSsrConfig } from '../../apps/web-ssr/src/config.ts';
import { blocks, withoutComments } from './hcl.mjs';

const read = (path) => withoutComments(readFileSync(new URL(path, import.meta.url), 'utf8'));
const names = (text, header) => {
  const [block] = blocks(text, header);
  assert.ok(block, `the map ${header} exists`);
  return [...block.body.matchAll(/^\s*([A-Z][A-Z0-9_]+)\s*=/gm)].map((m) => m[1]);
};
const facts = names(read('envs/prod/main.tf'), /mode_facts\s*=/);
const environment = (module) => [...facts, ...names(read(`modules/${module}/main.tf`), /^\s*env\s*=/)];

/** One value of the right shape per name the modules set; a name without one fails its test. */
const VALUES = {
  INFRA_PROFILE: 'azure',
  VENDOR_MODE: 'live',
  EDGE_MODE: 'cloudflare',
  PUBLIC_BASE_DOMAIN: 'example.com',
  CLIENT_IP_HEADER: 'x-prom-client-ip',
  PG_HOST: 'pg.postgres.database.azure.com',
  PG_PORT: '5432',
  PG_DATABASE: 'prometheus',
  PG_SSLMODE: 'verify-full',
  OPS_API_SERVER_DATABASE_URL: 'postgresql://ops_api_server@pg.postgres.database.azure.com:5432/prometheus',
  VALKEY_URL: 'rediss://cache.redis.azure.net:10000',
  AZURE_KEY_VAULT_URL: 'https://vault.vault.azure.net',
  AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
  AZURE_BLOB_ACCOUNT_URL: 'https://account.blob.core.windows.net',
  AZURE_ERASURES_ACCOUNT_URL: 'https://wiki.blob.core.windows.net',
  APP_PUBLIC_ORIGIN: 'https://app.example.com',
  PUBLIC_SITE_ORIGIN: 'https://example.com',
  PAY_PUBLIC_ORIGIN: 'https://pay.example.com',
  OPS_ORIGIN: 'https://ops.example.com',
  WIKI_API_ORIGIN: 'https://core.prometheus.internal:8787',
  NODE_EXTRA_CA_CERTS: '/run/prometheus/pki/stack-ca',
  SANDBOX_URL: 'http://doc-sandbox.prometheus.internal:8080',
  SANDBOX_CONCURRENCY: '4',
  DOCUMENT_CHECKING: 'enabled',
  EGRESS_DENY_CANARIES: '10.60.0.40:443,10.60.1.9:443',
};

/** What the OPERATOR chooses (terraform variables `ai_settings`, `vendor_toggles`, `core_settings`), at its smallest. */
const AI = {
  AI_MODE: 'live',
  OPENAI_PII_ALLOWED_HOSTS: '*.openai.azure.com',
  VERTEX_PII_ALLOWED_HOSTS: '*-aiplatform.googleapis.com,aiplatform.googleapis.com',
};
const CORE = {
  ...AI,
  TURNSTILE: 'enabled',
  TURNSTILE_HOSTNAMES: 'example.com,pay.example.com',
  MAIL_PROVIDER: 'resend',
  MAIL_FROM: 'Prometheus <no-reply@example.com>',
  OPS_ALERTS: 'telegram',
  BREAKER_UAH_PER_EUR: '44.50',
  PRICING_CATALOG: 'BETA_PRE_VAT',
  AZ_VAT_REGIME: 'PRE_STS_BETA',
  ACTIVE_SEASON: '2027-FALL',
  CAMPAIGNS_ENABLED: 'true',
  IMPRINT_REGISTRY_CODE: '00000000',
  IMPRINT_VAT_NUMBER: 'NOT_VAT_REGISTERED',
  IMPRINT_REGISTERED_ADDRESS: 'An address',
};

const PROCESSES = [
  {
    module: 'app-core',
    load: loadProdCoreConfig,
    chosen: CORE,
    optional: [
      'VENDOR_MODE',
      'EDGE_MODE',
      'PG_PORT',
      'PG_SSLMODE',
      'SANDBOX_CONCURRENCY',
      'PAY_PUBLIC_ORIGIN',
      'PUBLIC_SITE_ORIGIN',
      'OPS_ORIGIN',
    ],
  },
  {
    module: 'app-ops-api',
    load: loadOpsApiConfig,
    chosen: {},
    optional: ['VENDOR_MODE', 'EDGE_MODE', 'PG_SSLMODE', 'OPS_ORIGIN'],
  },
  {
    module: 'app-curator',
    load: loadProdCuratorConfig,
    chosen: AI,
    optional: ['VENDOR_MODE', 'EDGE_MODE', 'CLIENT_IP_HEADER', 'PG_PORT', 'PG_SSLMODE'],
  },
  {
    module: 'app-web-ssr',
    load: loadWebSsrConfig,
    chosen: {},
    optional: ['VENDOR_MODE', 'EDGE_MODE', 'PUBLIC_BASE_DOMAIN'],
  },
];

for (const { module, load, chosen, optional } of PROCESSES) {
  test(`ADR-S-T8-09: ${module} gives its process an environment it accepts`, async (t) => {
    const set = environment(module);
    const env = { ...chosen };
    for (const name of set) {
      assert.ok(name in VALUES, `${name}: has a value in this test`);
      env[name] = VALUES[name];
    }
    assert.doesNotThrow(() => load(env));
    for (const name of set.filter((n) => !optional.includes(n)))
      await t.test(`control: refused without ${name}`, () => {
        const { [name]: _dropped, ...rest } = env;
        assert.throws(() => load(rest));
      });
  });
}

// These two read their environment without a schema (the edge also needs its certificate files, which its own tests cover): here only the names are checked.
for (const { module, sources } of [
  { module: 'app-edge', sources: ['../../apps/edge/src/plan.ts'] },
  { module: 'job-migrate', sources: ['../../apps/migrate/src/main.ts'] },
])
  test(`ADR-S-T8-09: ${module} sets only names its process reads`, () => {
    const code = sources.map((path) => readFileSync(new URL(path, import.meta.url), 'utf8')).join('\n');
    const unread = (set) => set.filter((name) => !facts.includes(name) && !code.includes(`'${name}'`));
    assert.deepEqual(unread(environment(module)), []);
    assert.deepEqual(unread(['EDGE_UPSTREAM_COER']), ['EDGE_UPSTREAM_COER'], 'control: a misspelt name');
  });
