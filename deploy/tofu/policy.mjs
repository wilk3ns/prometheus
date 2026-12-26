/**
 * The rules of `deploy/tofu` that must hold whatever a provider thinks of the plan (ADR-S-T8-09, ADR-S-T8-16 decision 4 item 3). Each rule is a pure function over the sources: it returns what is wrong, in
 * words. `policy.test.mjs` runs them on the real files and, for each, on a copy with one mistake.
 *
 * @typedef {{ tofu: Record<string, string>, selfhostCompose: string, cloudflareV4: readonly string[], servedHosts: readonly string[] }} Sources  file texts by path, comments removed
 */
import { argument, blocks, strings } from './hcl.mjs';

const MAIN = 'envs/prod/main.tf';
const VARIABLES = 'envs/prod/variables.tf';
const NETWORK = 'modules/network/main.tf';
const NSG_CURATOR = 'modules/network/nsg-curator.tf';
const ENVIRONMENT = 'modules/container-env/main.tf';
const CURATOR = 'modules/app-curator/main.tf';
const EDGE = 'modules/app-edge/main.tf';
const STORAGE = 'modules/storage/main.tf';
const KEYVAULT = 'modules/keyvault/main.tf';
const CORE = 'modules/app-core/main.tf';
const SANDBOX = 'modules/app-sandbox/main.tf';

const all = (s) => Object.entries(s.tofu);
const one = (text, header) => blocks(text, header)[0]?.body ?? '';
const moduleCalls = (s) =>
  blocks(s.tofu[MAIN], /^module "[a-z_]+"/).map((b) => ({ name: strings(b.header)[0], body: b.body }));

/** The rule set of ADR-S-T8-16 decision 1, plus the two rows of the platform's own table (its subnet, its registry). name: [priority, access, protocol, ports, destinations] */
const CURATOR_RULES = {
  'allow-own-subnet': [100, 'Allow', '*', '*', 'local.zone_cidrs["curator"]'],
  'allow-registry': [110, 'Allow', 'Tcp', '443', 'local.registry_cidr'],
  'allow-postgres': [120, 'Allow', 'Tcp', '5432', '"${var.private_endpoints.postgres}/32"'],
  'allow-valkey': [121, 'Allow', 'Tcp', 'tostring(var.valkey_port)', '"${var.private_endpoints.valkey}/32"'],
  'allow-wiki-blob': [122, 'Allow', 'Tcp', '443', '"${var.private_endpoints.wiki_blob}/32"'],
  'allow-key-vault': [123, 'Allow', 'Tcp', '443', '"${var.private_endpoints.key_vaults["curator"]}/32"'],
  'allow-mcr': [130, 'Allow', 'Tcp', '443', '"MicrosoftContainerRegistry"'],
  'allow-front-door': [131, 'Allow', 'Tcp', '443', '"AzureFrontDoor.FirstParty"'],
  'allow-entra': [132, 'Allow', 'Tcp', '443', '"AzureActiveDirectory"'],
  'allow-monitor': [133, 'Allow', 'Tcp', '443', '"AzureMonitor"'],
  'deny-metadata': [200, 'Deny', '*', '*', '"AzurePlatformIMDS"'],
  'deny-udp': [210, 'Deny', 'Udp', '*', '"*"'],
  'deny-vnet': [220, 'Deny', '*', '*', '"VirtualNetwork"'],
  'deny-private': [
    ...[221, 'Deny', '*', '*'],
    '"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16"',
  ],
  'allow-public-web': [300, 'Allow', 'Tcp', '443', '"Internet"'],
  'deny-all': [4096, 'Deny', '*', '*', '"*"'],
};

/** Public access is off, in whichever of the two spellings the resource takes; a second argument that says otherwise, or neither of them, is not off. */
const publicAccessIsOff = (body) => {
  const said = [
    [argument(body, 'public_network_access'), '"Disabled"'],
    [argument(body, 'public_network_access_enabled'), 'false'],
  ].filter(([value]) => value !== undefined);
  return said.length > 0 && said.every(([value, off]) => value === off);
};

function curatorRules(text) {
  const entry =
    /^\s*([a-z-]+)\s*=\s*\{ priority = (\d+), access = "(\w+)", protocol = "([^"]+)", ports = ("[^"]*"|[^,]+), to = \[(.*)\] \}$/gm;
  return Object.fromEntries(
    [...text.matchAll(entry)].map(([, name, priority, access, protocol, ports, to]) => [
      name,
      [Number(priority), access, protocol, ports.replace(/^"(.*)"$/, '$1'), to],
    ]),
  );
}

/** @type {Record<string, (s: Sources) => string[]>} */
export const RULES = {
  'the curator is alone in its environment and its subnet, and has no ingress': (s) => {
    const out = [];
    const calls = moduleCalls(s);
    const onSubnet = calls.filter((c) => c.body.includes('zone_subnet_ids["curator"]')).map((c) => c.name);
    if (onSubnet.join() !== 'env_wiki_curator') out.push(`environments on snet-curator: ${onSubnet.join()}`);
    const inEnvironment = calls
      .filter((c) => c.body.includes('module.env_wiki_curator.id'))
      .map((c) => c.name);
    if (inEnvironment.join() !== 'curator') out.push(`modules in cae-wiki-curator: ${inEnvironment.join()}`);
    if (/\bingress\b/.test(s.tofu[CURATOR])) out.push('app-curator has an ingress');
    const app = one(s.tofu[CURATOR], /resource "azapi_resource" "this"/);
    if (argument(app, 'scale') !== '{ minReplicas = 1, maxReplicas = 1 }')
      out.push('the curator does not have exactly one replica');
    return out;
  },

  'nsg-curator is the rule set of the decision, with a deny-all at 4096': (s) => {
    const actual = curatorRules(s.tofu[NSG_CURATOR]);
    const names = new Set([...Object.keys(CURATOR_RULES), ...Object.keys(actual)]);
    const out = [...names].filter((n) => JSON.stringify(actual[n]) !== JSON.stringify(CURATOR_RULES[n]));
    const attached = all(s).flatMap(([, text]) =>
      blocks(text, /resource "azurerm_network_security_rule" "\w+"/).filter((b) =>
        b.body.includes('azurerm_network_security_group.curator.name'),
      ),
    );
    if (attached.length !== 2) out.push(`${attached.length} rule resources write to nsg-curator, expected 2`);
    return out;
  },

  "the two rows the platform adds to nsg-curator are the curator's /27 and the registry's /28, no wider": (
    s,
  ) => {
    const out = [];
    const rules = curatorRules(s.tofu[NSG_CURATOR]);
    for (const [name, to] of [
      ['allow-own-subnet', 'local.zone_cidrs["curator"]'],
      ['allow-registry', 'local.registry_cidr'],
    ])
      if (rules[name]?.[4] !== to) out.push(`${name}: ${rules[name]?.[4]}`);
    const network = s.tofu[NETWORK];
    const curator = argument(one(network, /zone_cidrs\s*=/), 'curator');
    if (curator !== '"10.60.0.128/27"') out.push(`the subnet of the curator is ${curator}`);
    const registry = argument(network, 'registry_cidr');
    if (registry !== '"10.60.1.32/28"') out.push(`the subnet of the registry is ${registry}`);
    return out;
  },

  "no rule names the platform's DNS": (s) =>
    all(s)
      .filter(([, text]) => strings(text).some((v) => /AzurePlatformDNS|168\.63\.129\.16/.test(v)))
      .map(([file]) => file),

  'the only any-host allow is the curator, TCP 443': (s) => {
    const out = [];
    for (const [file, text] of all(s)) {
      for (const line of text.split('\n').filter((l) => /"(Internet|0\.0\.0\.0\/0)"/.test(l)))
        if (file !== NSG_CURATOR || !/access = "Allow", protocol = "Tcp", ports = "443",/.test(line))
          out.push(`${file}: ${line.trim()}`);
      if (
        !file.startsWith('modules/network/') &&
        /"azurerm_network_security_(rule|group)"|\bsecurity_rule\b/.test(text)
      )
        out.push(`${file}: network rules live in modules/network`);
    }
    return out;
  },

  'the blob accounts are private and keyless, and the curator has no route to the vault account': (s) => {
    const out = [];
    const accounts = blocks(s.tofu[STORAGE], /resource "azurerm_storage_account" "\w+"/);
    if (accounts.length !== 2)
      out.push(`${accounts.length} storage accounts, expected the vault and the wiki`);
    for (const { header, body } of accounts) {
      if (!publicAccessIsOff(body)) out.push(`${header}: public network access`);
      if (argument(body, 'shared_access_key_enabled') !== 'false') out.push(`${header}: account keys work`);
    }
    if (s.tofu[NSG_CURATOR].includes('vault_blob')) out.push('nsg-curator names the vault account');
    if (
      one(s.tofu[MAIN], /^module "curator"/)
        .replace(/^.*egress_deny_canaries.*$/m, '')
        .includes('storage.vault')
    )
      out.push('module "curator" is given the vault account');
    return out;
  },

  'the curator identity has exactly two role assignments': (s) => {
    const out = [];
    const grants = blocks(s.tofu[CURATOR], /resource "azurerm_role_assignment" "\w+"/).map(
      ({ body }) =>
        `${argument(body, 'role_definition_name')} on ${argument(body, 'scope')}${/for_each|count/.test(body) ? ' (repeated)' : ''}`,
    );
    const expected = [
      '"Key Vault Secrets User" on var.key_vault.id',
      '"Storage Blob Data Contributor" on var.wiki.snapshots_container_id',
    ];
    if (JSON.stringify(grants.sort()) !== JSON.stringify(expected)) out.push(`grants: ${grants.join('; ')}`);
    const users = moduleCalls(s).filter((c) => c.body.includes('identities.service["curator"]'));
    if (users.map((c) => c.name).join() !== 'curator')
      out.push(`the identity is handed to: ${users.map((c) => c.name).join()}`);
    for (const [file, text] of all(s))
      if (/identities\.service\["curator"\]/.test(text) && file !== MAIN)
        out.push(`${file} uses the identity`);
    return out;
  },

  'the image-pull identity of the curator is for the platform only': (s) => {
    const out = [];
    const text = s.tofu[CURATOR];
    // azurerm has no word for it: an app or a job of that provider would hand the token to the container
    if (/resource "azurerm_container_app/.test(text)) out.push('a container is declared without the setting');
    if (
      argument(one(text, /pull_only\s*=/), 'identitySettings') !==
      '[{ identity = var.pull.identity_id, lifecycle = "None" }]'
    )
      out.push('the pull identity is available to the container');
    const containers = blocks(text, /resource "azapi_resource" "\w+"/).filter(({ body }) =>
      /^"Microsoft\.App\/(containerApps|jobs)@/.test(argument(body, 'type') ?? ''),
    );
    if (containers.length !== 2) out.push(`${containers.length} containers, expected the app and the probe`);
    for (const { header, body } of containers)
      if (!/^merge\(local\.pull_only, \{/.test(argument(body, 'configuration') ?? ''))
        out.push(`${header}: runs without the setting`);
    return out;
  },

  'the exports of erasures lie outside the vault account, for 35 days, and only the core reaches them': (
    s,
  ) => {
    const out = [];
    const container = one(s.tofu[STORAGE], /resource "azurerm_storage_container" "erasures_export"/);
    if (argument(container, 'name') !== '"erasures-export"')
      out.push('there is no container erasures-export');
    if (argument(container, 'storage_account_id') !== 'azurerm_storage_account.wiki.id')
      out.push('the container is not in the account beside the vault');
    if (argument(container, 'container_access_type') !== '"private"') out.push('the container is public');
    const expiry = blocks(s.tofu[STORAGE], /resource "azurerm_storage_management_policy" "\w+"/)
      .map(({ body }) => body)
      .filter((body) => argument(body, 'storage_account_id') === 'azurerm_storage_account.wiki.id');
    if (
      expiry.length !== 1 ||
      argument(expiry[0], 'enabled') !== 'true' ||
      argument(expiry[0], 'prefix_match') !== '["erasures-export/"]' ||
      argument(expiry[0], 'delete_after_days_since_creation_greater_than') !== '35'
    )
      out.push('the exports are not deleted after 35 days, or something else in the account is');
    const grant = one(s.tofu[CORE], /resource "azurerm_role_assignment" "erasures_data"/);
    if (
      argument(grant, 'scope') !== 'var.erasures.container_id' ||
      argument(grant, 'role_definition_name') !== '"Storage Blob Data Contributor"'
    )
      out.push('the core has no role on the container, or a wider one');
    const given = moduleCalls(s).filter((c) => c.body.includes('module.storage.erasures'));
    if (given.map((c) => c.name).join() !== 'core')
      out.push(`the exports are handed to: ${given.map((c) => c.name).join()}`);
    return out;
  },

  'restore-replay is a job run by hand on the image and the settings of the core, with no ingress': (s) => {
    const out = [];
    const jobs = blocks(s.tofu[CORE], /resource "azurerm_container_app_job" "\w+"/);
    const job = jobs[0]?.body ?? '';
    if (jobs.length !== 1 || argument(job, 'name') !== '"restore-replay"')
      out.push(`${jobs.length} jobs of the core, expected restore-replay`);
    if (!/\bmanual_trigger_config\b/.test(job) || /\b(schedule|event)_trigger_config\b/.test(job))
      out.push('it is not started by hand');
    if (argument(job, 'replica_retry_limit') !== '0') out.push('it is started again after a refusal');
    if (/\bingress\b/.test(job)) out.push('it has an ingress');
    const container = one(job, /\bcontainer/);
    if (argument(container, 'image') !== 'var.image') out.push('it runs another image');
    if (argument(container, 'command') !== '["node", "dist-prod/prod-restore-replay.js"]')
      out.push(`it runs ${argument(container, 'command')}`);
    if (argument(container, 'for_each') !== 'local.container_env') out.push('it has settings of its own');
    return out;
  },

  'EGRESS_DENY_CANARIES comes from module outputs': (s) => {
    const out = [];
    const wired = argument(one(s.tofu[MAIN], /^module "curator"/), 'egress_deny_canaries');
    if (wired !== '["${module.env_core.static_ip}:443", "${module.storage.vault.private_ip}:443"]')
      out.push(`module "curator" egress_deny_canaries = ${wired}`);
    if (argument(s.tofu[CURATOR], 'EGRESS_DENY_CANARIES') !== 'join(",", var.egress_deny_canaries)')
      out.push('app-curator does not hand the canaries to the process');
    return out;
  },

  'there is no IPv6 address anywhere': (s) =>
    all(s).flatMap(([file, text]) =>
      strings(text)
        .filter((v) => /^[0-9a-f:]*::[0-9a-f:]*(\/\d+)?$/i.test(v))
        .map((v) => `${file}: ${v}`),
    ),

  'every image is a variable that requires a digest': (s) => {
    const out = [];
    const variables = blocks(s.tofu[VARIABLES], /variable "[A-Z_]+_IMAGE"/);
    for (const { header, body } of variables)
      if (!one(body, /validation/).includes('@sha256:[0-9a-f]{64}$'))
        out.push(`${header} has no digest rule`);
    const declared = new Set(variables.map((v) => strings(v.header)[0]));
    const used = moduleCalls(s).flatMap((c) => [
      ...c.body.matchAll(/^\s*(?:image|sandbox|clamav|guard)\s*=\s*(\S+)$/gm),
    ]);
    if (used.length !== declared.size) out.push(`${used.length} images used, ${declared.size} declared`);
    for (const [, value] of used)
      if (!declared.has(value.replace(/^var\./, ''))) out.push(`image = ${value}`);
    for (const [file, text] of all(s))
      if (file.startsWith('modules/') && /\bimage\s*=\s*"/.test(text)) out.push(`${file}: a literal image`);
    return out;
  },

  'every first-party image variable is the one the self-hosted target pins': (s) => {
    const pinned = new Set(
      [...s.selfhostCompose.matchAll(/\$\{(PROMETHEUS_[A-Z_]+_IMAGE):\?/g)].map((m) => m[1]),
    );
    const used = moduleCalls(s).flatMap((c) =>
      [...c.body.matchAll(/var\.(PROMETHEUS_[A-Z_]+_IMAGE)/g)].map((m) => m[1]),
    );
    const out = used.filter((name) => !pinned.has(name)).map((name) => `${name} is not a self-hosted pin`);
    if (argument(one(s.tofu[MAIN], /^module "curator"/), 'image') !== 'var.PROMETHEUS_WIKI_CURATOR_IMAGE')
      out.push('the curator runs another image');
    // the sidecar that filters the curator's network is nftables on one host; here an NSG does it
    pinned.delete('PROMETHEUS_CURATOR_NET_IMAGE');
    for (const name of pinned) if (!used.includes(name)) out.push(`${name} is not deployed`);
    return out;
  },

  'the mode facts are written once, VENDOR_MODE is the literal live, and no setting can override them': (
    s,
  ) => {
    const out = [];
    const facts = one(s.tofu[MAIN], /^\s*mode_facts\s*=/);
    for (const name of ['INFRA_PROFILE', 'VENDOR_MODE', 'EDGE_MODE', 'PUBLIC_BASE_DOMAIN']) {
      const definitions = all(s).flatMap(([, text]) => text.match(new RegExp(`\\b${name}\\s*=`, 'g')) ?? []);
      if (definitions.length !== 1 || argument(facts, name) === undefined)
        out.push(`${name}: ${definitions.length} definitions`);
    }
    if (argument(facts, 'VENDOR_MODE') !== '"live"') out.push('VENDOR_MODE is not the literal "live"');
    if (argument(facts, 'INFRA_PROFILE') !== '"azure"') out.push('INFRA_PROFILE is not the literal "azure"');
    for (const [file, text] of all(s))
      for (const line of text.split('\n').filter((l) => /\bmerge\(.*mode_facts/.test(l)))
        if (!line.includes('var.mode_facts, local.env)')) out.push(`${file}: ${line.trim()}`);
    return out;
  },

  'exactly one environment, cae-front, has public access': (s) => {
    const out = [];
    const declared = all(s).flatMap(([file, text]) =>
      blocks(text, /resource "azurerm_container_app_environment" "\w+"/).map(({ body }) => ({ file, body })),
    );
    if (declared.map((d) => d.file).join() !== ENVIRONMENT)
      out.push(`environments are declared in ${declared.map((d) => d.file).join()}`);
    // the one module turns `internal` into the setting, in either spelling, and says it once
    const said = declared.flatMap(({ body }) =>
      ['public_network_access', 'public_network_access_enabled']
        .map((name) => argument(body, name))
        .filter((value) => value !== undefined),
    );
    if (said.length !== 1 || !['var.internal ? "Disabled" : "Enabled"', '!var.internal'].includes(said[0]))
      out.push(`public access of an environment = ${said.join(' and ')}`);
    const calls = moduleCalls(s).filter((c) => c.body.includes('modules/container-env"'));
    const open = calls.filter((c) => argument(c.body, 'internal') !== 'true');
    const front = open.map((c) => `${argument(c.body, 'name')} ${argument(c.body, 'internal')}`);
    if (front.join() !== '"cae-front" false') out.push(`public environments: ${front.join()}`);
    return out;
  },

  'only the edge environment faces the internet, and only Cloudflare may connect to it': (s) => {
    const out = [];
    const open = moduleCalls(s).filter((c) => argument(c.body, 'internal') === 'false');
    if (open.map((c) => c.name).join() !== 'env_front')
      out.push(`open environments: ${open.map((c) => c.name)}`);
    const listed = strings(/cloudflare_ipv4\s*=\s*\[([^\]]*)\]/.exec(s.tofu[EDGE])?.[1] ?? '');
    if (JSON.stringify(listed) !== JSON.stringify(s.cloudflareV4))
      out.push('the ranges differ from deploy/edge/trust.mjs');
    const restriction = one(s.tofu[EDGE], /dynamic "ip_security_restriction"/);
    if (argument(restriction, 'for_each') !== 'local.cloudflare_ipv4' || !restriction.includes('"Allow"'))
      out.push('the ingress of the edge is not restricted to the ranges');
    return out;
  },

  'Cloudflare serves every host of the edge and has no country rule': (s) => {
    const out = [];
    const text = s.tofu['modules/cloudflare/main.tf'];
    const names = strings(/for name in \[([^\]]*)\]/.exec(text)?.[1] ?? '').map((n) => `${n}.example.com`);
    if (JSON.stringify(['example.com', ...names].sort()) !== JSON.stringify([...s.servedHosts].sort()))
      out.push('the records are not the hosts the edge serves');
    if (/ip\.(src\.)?(geoip|country)|block|challenge/i.test(text)) out.push('a rule judges the visitor');
    return out;
  },

  'the key vaults are private, role-based and purge-protected': (s) => {
    const vault = one(s.tofu[KEYVAULT], /resource "azurerm_key_vault" "service"/);
    const expected = {
      rbac_authorization_enabled: 'true',
      purge_protection_enabled: 'true',
    };
    const out = Object.entries(expected)
      .filter(([name, value]) => argument(vault, name) !== value)
      .map(([name]) => name);
    if (!publicAccessIsOff(vault)) out.push('public network access');
    return out;
  },

  'the sandbox has no identity its code can use, no name to resolve and four replicas': (s) => {
    const out = [];
    const text = s.tofu[SANDBOX];
    if (/var\.identity|key_vault/.test(text)) out.push('the sandbox is given an identity or a key vault');
    if (!text.includes('lifecycle = "None"')) out.push('the pull identity is available to the container');
    if (
      !/everything\s*=\s*\["\."\]/.test(text) ||
      !/everything\s*=\s*\{ priority = \d+, action = "Block" \}/.test(text)
    )
      out.push('names are not blocked');
    if (!text.includes('minReplicas = 4')) out.push('fewer than four replicas');
    const used = moduleCalls(s).filter((c) => c.body.includes('module.env_sandbox.id'));
    if (used.map((c) => c.name).join() !== 'sandbox') out.push('something else runs in cae-sandbox');
    return out;
  },
};
