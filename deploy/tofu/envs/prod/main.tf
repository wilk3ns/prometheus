# The Azure target (ADR-S-T8-09, ADR-S-T8-16): the production images of the self-hosted target behind the same ports, in six Container Apps environments.
# VALIDATED FOR SYNTAX AND TYPES ONLY (`pnpm tofu:check`). No Azure account was used: what only a real one can prove is listed in src/README.md, "Azure target".

provider "azurerm" {
  subscription_id     = var.subscription_id
  storage_use_azuread = true
  features {}
}
provider "azapi" {
  subscription_id = var.subscription_id
}
# the token comes from CLOUDFLARE_API_TOKEN
provider "cloudflare" {}

data "azurerm_client_config" "current" {}

locals {
  # THE mode facts, once. Every process gets this map and nothing overrides it. VENDOR_MODE is a literal: a rehearsal never runs on Azure (REHEARSAL_FORBIDDEN_ON_AZURE).
  mode_facts = {
    INFRA_PROFILE      = "azure"
    VENDOR_MODE        = "live"
    EDGE_MODE          = "cloudflare"
    PUBLIC_BASE_DOMAIN = var.public_base_domain
    CLIENT_IP_HEADER   = "x-prom-client-ip"
  }
  origins = {
    site = "https://${var.public_base_domain}"
    app  = "https://app.${var.public_base_domain}"
    pay  = "https://pay.${var.public_base_domain}"
    ops  = "https://ops.${var.public_base_domain}"
  }
  # one name per listener that is called from another environment. TCP ingress routes by port, so the name only has to resolve and to be in the listener's certificate.
  internal_zone = "prometheus.internal"
}

resource "azurerm_resource_group" "main" {
  name     = var.resource_group_name
  location = var.location
}

resource "azurerm_log_analytics_workspace" "main" {
  name                = "log-prometheus"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  sku                 = "PerGB2018"
  retention_in_days   = 30
}

# --- network, stores, identities ---------------------------------------------------------------------------------------------------
module "network" {
  source              = "../../modules/network"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  private_endpoints = {
    postgres   = module.postgres.private_ip
    valkey     = module.valkey.private_ip
    vault_blob = module.storage.vault.private_ip
    wiki_blob  = module.storage.wiki.private_ip
    key_vaults = module.keyvault.private_ips
  }
  valkey_port = module.valkey.port
}

module "identities" {
  source              = "../../modules/identities"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
}

module "registry" {
  source              = "../../modules/registry"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  name_prefix         = var.name_prefix
  subnet_id           = module.network.registry_subnet_id
  private_dns_zone_id = module.network.private_dns_zone_ids["registry"]
}

module "keyvault" {
  source              = "../../modules/keyvault"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  name_prefix         = var.name_prefix
  tenant_id           = data.azurerm_client_config.current.tenant_id
  subnet_id           = module.network.private_endpoint_subnet_id
  private_dns_zone_id = module.network.private_dns_zone_ids["key_vault"]
}

module "postgres" {
  source                 = "../../modules/postgres"
  resource_group_name    = azurerm_resource_group.main.name
  location               = azurerm_resource_group.main.location
  name_prefix            = var.name_prefix
  admin_password         = var.pg_admin_password
  admin_password_version = var.pg_admin_password_version
  subnet_id              = module.network.private_endpoint_subnet_id
  private_dns_zone_id    = module.network.private_dns_zone_ids["postgres"]
}

module "valkey" {
  source              = "../../modules/valkey"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  name_prefix         = var.name_prefix
  subnet_id           = module.network.private_endpoint_subnet_id
  private_dns_zone_id = module.network.private_dns_zone_ids["valkey"]
}

module "storage" {
  source              = "../../modules/storage"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  name_prefix         = var.name_prefix
  browser_origins     = [local.origins.app, local.origins.ops]
  subnet_id           = module.network.private_endpoint_subnet_id
  private_dns_zone_id = module.network.private_dns_zone_ids["blob"]
}

# --- environments ------------------------------------------------------------------------------------------------------------------
module "env_front" {
  source                     = "../../modules/container-env"
  resource_group_name        = azurerm_resource_group.main.name
  location                   = azurerm_resource_group.main.location
  name                       = "cae-front"
  subnet_id                  = module.network.zone_subnet_ids["front"]
  internal                   = false
  log_analytics_workspace_id = azurerm_log_analytics_workspace.main.id
}

module "env_core" {
  source                     = "../../modules/container-env"
  resource_group_name        = azurerm_resource_group.main.name
  location                   = azurerm_resource_group.main.location
  name                       = "cae-core"
  subnet_id                  = module.network.zone_subnet_ids["core"]
  internal                   = true
  log_analytics_workspace_id = azurerm_log_analytics_workspace.main.id
}

module "env_ops_api" {
  source                     = "../../modules/container-env"
  resource_group_name        = azurerm_resource_group.main.name
  location                   = azurerm_resource_group.main.location
  name                       = "cae-ops-api"
  subnet_id                  = module.network.zone_subnet_ids["ops-api"]
  internal                   = true
  log_analytics_workspace_id = azurerm_log_analytics_workspace.main.id
}

module "env_wiki_curator" {
  source                     = "../../modules/container-env"
  resource_group_name        = azurerm_resource_group.main.name
  location                   = azurerm_resource_group.main.location
  name                       = "cae-wiki-curator"
  subnet_id                  = module.network.zone_subnet_ids["curator"]
  internal                   = true
  log_analytics_workspace_id = azurerm_log_analytics_workspace.main.id
}

module "env_sandbox" {
  source                     = "../../modules/container-env"
  resource_group_name        = azurerm_resource_group.main.name
  location                   = azurerm_resource_group.main.location
  name                       = "cae-sandbox"
  subnet_id                  = module.network.zone_subnet_ids["sandbox"]
  internal                   = true
  log_analytics_workspace_id = azurerm_log_analytics_workspace.main.id
}

module "env_migrate" {
  source                     = "../../modules/container-env"
  resource_group_name        = azurerm_resource_group.main.name
  location                   = azurerm_resource_group.main.location
  name                       = "cae-migrate"
  subnet_id                  = module.network.zone_subnet_ids["migrate"]
  internal                   = true
  log_analytics_workspace_id = azurerm_log_analytics_workspace.main.id
}

resource "azurerm_private_dns_zone" "internal" {
  name                = local.internal_zone
  resource_group_name = azurerm_resource_group.main.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "internal" {
  name                = "internal"
  private_dns_zone_id = azurerm_private_dns_zone.internal.id
  virtual_network_id  = module.network.main_vnet_id
}

resource "azurerm_private_dns_a_record" "listener" {
  for_each = {
    core        = module.env_core.static_ip
    ops-api     = module.env_ops_api.static_ip
    doc-sandbox = module.env_sandbox.static_ip
  }
  name                = each.key
  private_dns_zone_id = azurerm_private_dns_zone.internal.id
  ttl                 = 300
  records             = [each.value]
}

# --- processes ---------------------------------------------------------------------------------------------------------------------
module "job_migrate" {
  source              = "../../modules/job-migrate"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  environment_id      = module.env_migrate.id
  image               = var.PROMETHEUS_MIGRATE_IMAGE
  pull                = module.registry.pull
  mode_facts          = local.mode_facts
  identity            = module.identities.service["migrate"]
  key_vault           = module.keyvault.service["migrate"]
  postgres            = module.postgres.connection
}

module "core" {
  source              = "../../modules/app-core"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  environment_id      = module.env_core.id
  image               = var.PROMETHEUS_CORE_IMAGE
  pull                = module.registry.pull
  mode_facts          = local.mode_facts
  identity            = module.identities.service["core"]
  key_vault           = module.keyvault.service["core"]
  postgres            = module.postgres.connection
  valkey_url          = module.valkey.url
  vault               = module.storage.vault
  erasures            = module.storage.erasures
  origins             = local.origins
  sandbox_url         = "http://doc-sandbox.${local.internal_zone}:8080"
  settings            = merge(var.core_settings, var.ai_settings, var.vendor_toggles)
}

module "ops_api" {
  source              = "../../modules/app-ops-api"
  resource_group_name = azurerm_resource_group.main.name
  environment_id      = module.env_ops_api.id
  image               = var.PROMETHEUS_OPS_API_IMAGE
  pull                = module.registry.pull
  mode_facts          = local.mode_facts
  identity            = module.identities.service["ops-api"]
  key_vault           = module.keyvault.service["ops-api"]
  postgres            = module.postgres.connection
  valkey_url          = module.valkey.url
  vault               = module.storage.vault
  ops_origin          = local.origins.ops
}

module "web_ssr" {
  source              = "../../modules/app-web-ssr"
  resource_group_name = azurerm_resource_group.main.name
  environment_id      = module.env_front.id
  image               = var.PROMETHEUS_WEB_SSR_IMAGE
  pull                = module.registry.pull
  mode_facts          = local.mode_facts
  identity            = module.identities.service["web-ssr"]
  key_vault           = module.keyvault.service["web-ssr"]
  site_origin         = local.origins.site
  wiki_api_origin     = "https://core.${local.internal_zone}:8787"
  stack_ca_pem        = var.stack_ca_pem
}

module "edge" {
  source              = "../../modules/app-edge"
  resource_group_name = azurerm_resource_group.main.name
  environment_id      = module.env_front.id
  image               = var.PROMETHEUS_EDGE_IMAGE
  pull                = module.registry.pull
  mode_facts          = local.mode_facts
  identity            = module.identities.service["edge"]
  key_vault           = module.keyvault.service["edge"]
  settings            = merge(var.vendor_toggles, var.public_values)
  stack_ca_pem        = var.stack_ca_pem
  trusted_proxy_cidrs = [module.network.front_subnet_cidr]
  upstreams = {
    core    = "https://core.${local.internal_zone}:8787"
    ops_api = "https://ops-api.${local.internal_zone}:8788"
    ssr     = "https://web-ssr:7111"
    blob    = "${module.storage.vault.url}:443"
  }
}

module "curator" {
  source               = "../../modules/app-curator"
  resource_group_id    = azurerm_resource_group.main.id
  location             = azurerm_resource_group.main.location
  environment_id       = module.env_wiki_curator.id
  image                = var.PROMETHEUS_WIKI_CURATOR_IMAGE
  pull                 = module.registry.pull
  mode_facts           = local.mode_facts
  identity             = module.identities.service["curator"]
  key_vault            = module.keyvault.service["curator"]
  postgres             = module.postgres.connection
  valkey_url           = module.valkey.url
  wiki                 = module.storage.wiki
  ai_settings          = var.ai_settings
  egress_deny_canaries = ["${module.env_core.static_ip}:443", "${module.storage.vault.private_ip}:443"]
}

module "sandbox" {
  source            = "../../modules/app-sandbox"
  location          = azurerm_resource_group.main.location
  resource_group_id = azurerm_resource_group.main.id
  environment_id    = module.env_sandbox.id
  vnet_id           = module.network.sandbox_vnet_id
  pull              = module.registry.pull
  images = {
    sandbox = var.PROMETHEUS_DOC_SANDBOX_IMAGE
    clamav  = var.CLAMAV_IMAGE
    guard   = var.CLAMD_GUARD_IMAGE
  }
  job_public_jwk  = var.sandbox_job_public_jwk
  vault_blob_host = module.storage.vault.host
  clamd_conf      = replace(file("${path.root}/../../../selfhost/config/clamd.conf"), "TCPAddr 0.0.0.0", "TCPAddr 127.0.0.1")
  guard_script    = file("${path.root}/../../../images/clamd-guard/guard.mjs")
}

module "cloudflare" {
  source             = "../../modules/cloudflare"
  zone_id            = var.cloudflare_zone_id
  public_base_domain = var.public_base_domain
  edge_fqdn          = module.edge.fqdn
  edge_port          = 8443
}

module "alerts" {
  source                     = "../../modules/alerts"
  resource_group_name        = azurerm_resource_group.main.name
  location                   = azurerm_resource_group.main.location
  resource_group_id          = azurerm_resource_group.main.id
  alert_email                = var.alert_email
  log_analytics_workspace_id = azurerm_log_analytics_workspace.main.id
  monthly_budget             = var.monthly_budget
  budget_start               = var.budget_start
}
