// ADR-S-T8-09 and ADR-S-T8-16 decision 4 item 3, offline: every rule of `policy.mjs` holds on the committed sources and FAILS on a copy with one mistake (the control). Run by `pnpm tofu:check`; needs neither
// OpenTofu nor Docker.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { servedHosts } from '../edge/matrix.mjs';
import { CLOUDFLARE_RANGES } from '../edge/trust.mjs';
import { withoutComments } from './hcl.mjs';
import { RULES } from './policy.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

const files = ['envs/prod', 'modules']
  .flatMap((dir) =>
    readdirSync(new URL(`${dir}/`, import.meta.url), { recursive: true }).map(
      (f) => `${dir}/${f.replaceAll('\\', '/')}`,
    ),
  )
  .filter((path) => path.endsWith('.tf') && !path.includes('/.terraform/'));

const sources = {
  tofu: Object.fromEntries(files.map((path) => [path, withoutComments(read(path))])),
  selfhostCompose: read('../selfhost/compose.yaml'),
  cloudflareV4: CLOUDFLARE_RANGES.v4,
  servedHosts: servedHosts('example.com'),
};

const MAIN = 'envs/prod/main.tf';
const NETWORK = 'modules/network/main.tf';
const NSG = 'modules/network/nsg-curator.tf';
const ENVIRONMENT = 'modules/container-env/main.tf';
const STORAGE = 'modules/storage/main.tf';
const KEYVAULT = 'modules/keyvault/main.tf';
const ZONES = 'modules/network/nsg-zones.tf';
const CURATOR = 'modules/app-curator/main.tf';
const CORE = 'modules/app-core/main.tf';
const append = (text) => (source) => `${source}\n${text}\n`;
const swap = (from, to) => (source) => {
  assert.ok(from instanceof RegExp ? from.test(source) : source.includes(from), `the control finds ${from}`);
  return source.replace(from, to);
};

/** rule -> [what the mistake is, file, edit][] */
const MISTAKES = {
  'the curator is alone in its environment and its subnet, and has no ingress': [
    [
      'an ingress',
      CURATOR,
      swap(
        'activeRevisionsMode = "Single"',
        'activeRevisionsMode = "Single", ingress = { external = false }',
      ),
    ],
    ['the core moves into its environment', MAIN, swap('module.env_core.id', 'module.env_wiki_curator.id')],
    [
      'another environment on its subnet',
      MAIN,
      swap('zone_subnet_ids["core"]', 'zone_subnet_ids["curator"]'),
    ],
    ['a second replica', CURATOR, swap('maxReplicas = 1', 'maxReplicas = 2')],
  ],
  'nsg-curator is the rule set of the decision, with a deny-all at 4096': [
    ['no deny-all', NSG, swap(/^\s*deny-all .*$/m, '')],
    ['the public allow before the private deny', NSG, swap('priority = 300', 'priority = 205')],
    ['UDP allowed', NSG, swap(/^\s*deny-udp .*$/m, '')],
    ['one private range forgotten', NSG, swap('"100.64.0.0/10", ', '')],
    [
      'a rule added by another resource',
      ZONES,
      append(
        'resource "azurerm_network_security_rule" "x" {\n network_security_group_name = azurerm_network_security_group.curator.name\n}',
      ),
    ],
  ],
  "the two rows the platform adds to nsg-curator are the curator's /27 and the registry's /28, no wider": [
    ['a wider subnet of the curator', NETWORK, swap('"10.60.0.128/27"', '"10.60.0.128/25"')],
    ['a wider subnet of the registry', NETWORK, swap('"10.60.1.32/28"', '"10.60.1.0/24"')],
    ['its own row allows the VNet', NSG, swap('to = [local.zone_cidrs["curator"]]', 'to = ["10.60.0.0/20"]')],
    ['the registry row allows its /24', NSG, swap('to = [local.registry_cidr]', 'to = ["10.60.1.0/24"]')],
  ],
  "no rule names the platform's DNS": [
    ['its service tag', NSG, swap('"AzurePlatformIMDS"', '"AzurePlatformDNS"')],
    ['its address', ZONES, append('x = ["168.63.129.16/32"]')],
  ],
  'the only any-host allow is the curator, TCP 443': [
    ['port 80 as well', NSG, swap(/ports = "443"(, +to = \["Internet"\])/, 'ports = "80"$1')],
    [
      'the core zone gets one',
      ZONES,
      append('x = { access = "Allow", protocol = "Tcp", ports = "443", to = ["Internet"] }'),
    ],
    [
      'a rule outside the network module',
      'modules/app-core/main.tf',
      append('resource "azurerm_network_security_rule" "x" {}'),
    ],
  ],
  'the blob accounts are private and keyless, and the curator has no route to the vault account': [
    ['a public account', STORAGE, swap('"Disabled"', '"Enabled"')],
    [
      'a public account, in the other spelling',
      STORAGE,
      swap(/public_network_access\s*= "Disabled"/, 'public_network_access_enabled = true'),
    ],
    ['nothing said (public by default)', STORAGE, swap(/public_network_access\s*= "Disabled"/, '')],
    [
      'the two spellings disagree',
      STORAGE,
      swap(/(public_network_access\s*= "Disabled")/, '$1\n  public_network_access_enabled = true'),
    ],
    [
      'account keys',
      STORAGE,
      swap(/shared_access_key_enabled\s*= false/, 'shared_access_key_enabled = true'),
    ],
    [
      'the vault address in its rules',
      NSG,
      swap('private_endpoints.wiki_blob', 'private_endpoints.vault_blob'),
    ],
  ],
  'the curator identity has exactly two role assignments': [
    [
      'a third',
      CURATOR,
      append('resource "azurerm_role_assignment" "x" {\n scope = var.y\n role_definition_name = "Reader"\n}'),
    ],
    ['a wider role', CURATOR, swap('"Storage Blob Data Contributor"', '"Storage Blob Data Owner"')],
    ['the identity handed to the core', MAIN, swap('service["core"]', 'service["curator"]')],
  ],
  'the image-pull identity of the curator is for the platform only': [
    ['a token for the container', CURATOR, swap('lifecycle = "None"', 'lifecycle = "All"')],
    ['no setting at all', CURATOR, swap(/^\s*identitySettings = .*$/m, '')],
    [
      'the probe job runs without it',
      CURATOR,
      swap(
        'merge(local.pull_only, {\n        triggerType',
        'merge(local.registry_only, {\n        triggerType',
      ),
    ],
    [
      'the provider that cannot say it',
      CURATOR,
      append('resource "azurerm_container_app" "x" {\n image = var.image\n}'),
    ],
  ],
  'the exports of erasures lie outside the vault account, for 35 days, and only the core reaches them': [
    [
      'in the vault account',
      STORAGE,
      swap(
        /(name +=) "erasures-export"\n(\s*storage_account_id +=) azurerm_storage_account\.wiki\.id/,
        '$1 "erasures-export"\n$2 azurerm_storage_account.vault.id',
      ),
    ],
    ['kept for ever', STORAGE, swap('resource "azurerm_storage_management_policy" "wiki"', 'x "y"')],
    ['kept for a week', STORAGE, swap(/greater_than = 35/, 'greater_than = 7')],
    ['the Wiki snapshots expire too', STORAGE, swap('["erasures-export/"]', '["erasures-export/", "wiki"]')],
    ['the core may not write it', CORE, swap('var.erasures.container_id', 'var.vault.account_id')],
    [
      'handed to the curator as well',
      MAIN,
      swap('module.storage.wiki\n', 'module.storage.wiki\n  erasures = module.storage.erasures\n'),
    ],
  ],
  'restore-replay is a job run by hand on the image and the settings of the core, with no ingress': [
    ['no job', CORE, swap('resource "azurerm_container_app_job"', 'x')],
    [
      'on a schedule',
      CORE,
      swap('manual_trigger_config {}', 'schedule_trigger_config {\n cron_expression = "0 3 * * *"\n }'),
    ],
    ['with an ingress', CORE, swap('manual_trigger_config {}', 'manual_trigger_config {}\n  ingress {}')],
    ['tried again', CORE, swap(/replica_retry_limit +=\s*0/, 'replica_retry_limit = 3')],
    [
      'the server instead of the entry',
      CORE,
      swap('dist-prod/prod-restore-replay.js', 'dist-prod/server-prod.js'),
    ],
    ['an override flag baked in', CORE, swap('replay.js"]', 'replay.js", "--accept-missing-erasures"]')],
  ],
  'EGRESS_DENY_CANARIES comes from module outputs': [
    ['a literal address', MAIN, swap('${module.env_core.static_ip}:443', '10.0.0.1:443')],
    ['not handed on', CURATOR, swap(/EGRESS_DENY_CANARIES\s*=.*/, '')],
  ],
  'there is no IPv6 address anywhere': [
    ['a VNet range', NETWORK, swap('["10.60.0.0/20"]', '["10.60.0.0/20", "fd00:db8::/48"]')],
  ],
  'every image is a variable that requires a digest': [
    ['a tag is enough', 'envs/prod/variables.tf', swap('@sha256:[0-9a-f]{64}$', ':.+$')],
    ['a literal image in a module', CURATOR, swap(/image\s*= var\.image/, 'image = "x:latest"')],
    ['a literal image in the root', MAIN, swap('var.CLAMAV_IMAGE', '"clamav:latest"')],
  ],
  'every first-party image variable is the one the self-hosted target pins': [
    [
      'a curator image of its own',
      MAIN,
      swap('var.PROMETHEUS_WIKI_CURATOR_IMAGE', 'var.PROMETHEUS_AZURE_CURATOR_IMAGE'),
    ],
    ['one image not deployed', MAIN, swap('var.PROMETHEUS_WEB_SSR_IMAGE', 'var.PROMETHEUS_EDGE_IMAGE')],
  ],
  'the mode facts are written once, VENDOR_MODE is the literal live, and no setting can override them': [
    ['a rehearsal', MAIN, swap('"live"', '"rehearsal"')],
    ['a vendor mode variable', MAIN, swap(/VENDOR_MODE\s*= "live"/, 'VENDOR_MODE = var.vendor_mode')],
    [
      'a second definition',
      CURATOR,
      swap('EGRESS_DENY_CANARIES', 'EDGE_MODE = "acme"\n    EGRESS_DENY_CANARIES'),
    ],
    [
      'settings that win',
      'modules/app-core/main.tf',
      swap(
        'merge(var.settings, var.mode_facts, local.env)',
        'merge(var.mode_facts, local.env, var.settings)',
      ),
    ],
    [
      'settings that win in the curator',
      CURATOR,
      swap(
        'merge(var.ai_settings, var.mode_facts, local.env)',
        'merge(var.mode_facts, local.env, var.ai_settings)',
      ),
    ],
  ],
  'exactly one environment, cae-front, has public access': [
    ['the core as well', MAIN, swap(/internal(\s*)= true/, 'internal$1= false')],
    ['none', MAIN, swap(/internal(\s*)= false/, 'internal$1= true')],
    ['chosen by a variable', MAIN, swap(/internal(\s*)= true/, 'internal$1= var.internal')],
    ['another one instead', MAIN, swap('"cae-front"', '"cae-core"')],
    ['every environment', ENVIRONMENT, swap('var.internal ? "Disabled" : "Enabled"', '"Enabled"')],
    ['nothing said', ENVIRONMENT, swap(/public_network_access\s*=.*/, '')],
    [
      'one declared beside the module',
      MAIN,
      append('resource "azurerm_container_app_environment" "x" {\n name = "cae-x"\n}'),
    ],
  ],
  'only the edge environment faces the internet, and only Cloudflare may connect to it': [
    ['an open core environment', MAIN, swap(/internal(\s*)= true/, 'internal$1= false')],
    ['a range missing', 'modules/app-edge/main.tf', swap('"131.0.72.0/22"', '')],
    ['no restriction', 'modules/app-edge/main.tf', swap('ip_security_restriction" {', 'x" {')],
  ],
  'Cloudflare serves every host of the edge and has no country rule': [
    ['pay. forgotten', 'modules/cloudflare/main.tf', swap('"pay", ', '')],
    ['a country rule', 'modules/cloudflare/main.tf', swap('"true"', '"ip.src.country eq \\"DE\\""')],
  ],
  'the key vaults are private, role-based and purge-protected': [
    [
      'no purge protection',
      KEYVAULT,
      swap(/purge_protection_enabled\s*= true/, 'purge_protection_enabled = false'),
    ],
    [
      'a public vault',
      KEYVAULT,
      swap(/public_network_access_enabled\s*= false/, 'public_network_access_enabled = true'),
    ],
  ],
  'the sandbox has no identity its code can use, no name to resolve and four replicas': [
    [
      'a token for the container',
      'modules/app-sandbox/main.tf',
      swap('lifecycle = "None"', 'lifecycle = "All"'),
    ],
    ['names resolve', 'modules/app-sandbox/main.tf', swap('action = "Block"', 'action = "Alert"')],
    ['one replica', 'modules/app-sandbox/main.tf', swap('minReplicas = 4', 'minReplicas = 1')],
  ],
};

/** rule -> [another way to say the same, file, edit][]: the provider replaced one spelling of "public access off" by another, and a resource may take either. */
const EQUIVALENTS = {
  'the blob accounts are private and keyless, and the curator has no route to the vault account': [
    [
      'the boolean spelling',
      STORAGE,
      swap(/public_network_access\s*= "Disabled"/g, 'public_network_access_enabled = false'),
    ],
  ],
  'the key vaults are private, role-based and purge-protected': [
    [
      'the word spelling',
      KEYVAULT,
      swap(/public_network_access_enabled\s*= false/, 'public_network_access = "Disabled"'),
    ],
  ],
  'exactly one environment, cae-front, has public access': [
    [
      'the boolean spelling',
      ENVIRONMENT,
      swap(/public_network_access\s*=.*/, 'public_network_access_enabled = !var.internal'),
    ],
  ],
};

const edited = (file, edit) => ({
  ...sources,
  tofu: { ...sources.tofu, [file]: edit(sources.tofu[file]) },
});

for (const [name, rule] of Object.entries(RULES)) {
  test(`ADR-S-T8-09/16: ${name}`, async (t) => {
    assert.deepEqual(rule(sources), []);
    assert.ok(MISTAKES[name]?.length > 0, 'the rule has a failing control');
    for (const [mistake, file, edit] of MISTAKES[name])
      await t.test(`control fails: ${mistake}`, () => assert.notDeepEqual(rule(edited(file, edit)), []));
    for (const [spelling, file, edit] of EQUIVALENTS[name] ?? [])
      await t.test(`also holds: ${spelling}`, () => assert.deepEqual(rule(edited(file, edit)), []));
  });
}
