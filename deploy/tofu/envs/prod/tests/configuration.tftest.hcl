# The whole configuration, planned against MOCKED providers: no network, no account, no credential, no state. The real providers still check every argument (names, sizes, ids, API bodies), and every
# expression is evaluated, so this finds what `validate` cannot. It proves nothing about Azure.

mock_provider "azurerm" {
  mock_data "azurerm_client_config" {
    defaults = {
      tenant_id = "00000000-0000-0000-0000-000000000000"
    }
  }
  mock_resource "azurerm_resource_group" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg"
    }
  }
  mock_resource "azurerm_virtual_network" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/vnet"
    }
  }
  mock_resource "azurerm_subnet" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/vnet/subnets/snet"
    }
  }
  mock_resource "azurerm_network_security_group" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/networkSecurityGroups/nsg"
    }
  }
  mock_resource "azurerm_private_dns_zone" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/privateDnsZones/zone.example"
    }
  }
  mock_resource "azurerm_private_endpoint" {
    defaults = {
      id                         = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/privateEndpoints/pe"
      private_service_connection = { private_ip_address = "10.60.1.9" }
    }
  }
  mock_resource "azurerm_log_analytics_workspace" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.OperationalInsights/workspaces/log"
    }
  }
  mock_resource "azurerm_monitor_action_group" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Insights/actionGroups/ag"
    }
  }
  mock_resource "azurerm_user_assigned_identity" {
    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id"
      client_id    = "00000000-0000-0000-0000-000000000001"
      principal_id = "00000000-0000-0000-0000-000000000002"
    }
  }
  mock_resource "azurerm_container_registry" {
    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.ContainerRegistry/registries/images"
      login_server = "images.azurecr.io"
    }
  }
  mock_resource "azurerm_key_vault" {
    defaults = {
      id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.KeyVault/vaults/vault"
      vault_uri = "https://vault.vault.azure.net/"
    }
  }
  mock_resource "azurerm_postgresql_flexible_server" {
    defaults = {
      id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.DBforPostgreSQL/flexibleServers/pg"
      fqdn = "pg.postgres.database.azure.com"
    }
  }
  mock_resource "azurerm_managed_redis" {
    defaults = {
      id               = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Cache/redisEnterprise/cache"
      hostname         = "cache.redis.azure.net"
      default_database = { port = 10000 }
    }
  }
  mock_resource "azurerm_storage_account" {
    defaults = {
      id                = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/account"
      primary_blob_host = "account.blob.core.windows.net"
    }
  }
  mock_resource "azurerm_storage_container" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/account/blobServices/default/containers/container"
    }
  }
  mock_resource "azurerm_container_app_environment" {
    defaults = {
      id                = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.App/managedEnvironments/cae"
      static_ip_address = "10.60.0.40"
    }
  }
}
mock_provider "azapi" {
  mock_resource "azapi_resource" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/dnsResolverPolicies/policy"
    }
  }
}
mock_provider "cloudflare" {}

variables {
  subscription_id               = "00000000-0000-0000-0000-000000000000"
  name_prefix                   = "promtest"
  public_base_domain            = "example.com"
  PROMETHEUS_CORE_IMAGE         = "r.example/core@sha256:1111111111111111111111111111111111111111111111111111111111111111"
  PROMETHEUS_OPS_API_IMAGE      = "r.example/ops-api@sha256:1111111111111111111111111111111111111111111111111111111111111111"
  PROMETHEUS_WEB_SSR_IMAGE      = "r.example/web-ssr@sha256:1111111111111111111111111111111111111111111111111111111111111111"
  PROMETHEUS_EDGE_IMAGE         = "r.example/edge@sha256:1111111111111111111111111111111111111111111111111111111111111111"
  PROMETHEUS_MIGRATE_IMAGE      = "r.example/migrate@sha256:1111111111111111111111111111111111111111111111111111111111111111"
  PROMETHEUS_WIKI_CURATOR_IMAGE = "r.example/wiki-curator@sha256:1111111111111111111111111111111111111111111111111111111111111111"
  PROMETHEUS_DOC_SANDBOX_IMAGE  = "r.example/doc-sandbox@sha256:1111111111111111111111111111111111111111111111111111111111111111"
  CLAMAV_IMAGE                  = "r.example/clamav@sha256:1111111111111111111111111111111111111111111111111111111111111111"
  CLAMD_GUARD_IMAGE             = "r.example/node@sha256:1111111111111111111111111111111111111111111111111111111111111111"
  vendor_toggles                = { PAYMENTS = "disabled", VENDOR_MODE = "rehearsal" }
  public_values                 = {}
  ai_settings                   = { AI_MODE = "live" }
  core_settings                 = { MAIL_PROVIDER = "none" }
  stack_ca_pem                  = "not a certificate"
  sandbox_job_public_jwk        = "{}"
  pg_admin_password             = "not-a-password"
  cloudflare_zone_id            = "00000000000000000000000000000000"
  alert_email                   = "operator@example.com"
  monthly_budget                = 1
  budget_start                  = "2027-01-01T00:00:00Z"
}

run "whole_configuration" {
  command = plan
}
