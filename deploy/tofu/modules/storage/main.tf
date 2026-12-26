# Two blob accounts (ADR-S-T8-16): the vault (`quarantine`, `clean-vault`, `exports`) and, apart from it, the Wiki snapshots of the curator. No account key works, nothing is public, and a browser reaches
# the vault only through the edge. The curator has no route to the vault account and no role on it. The core's export of the erasure record (`erasures-export`, T8 P17.3) lies in the second account too:
# it exists for the day the database is lost, and is encrypted before it leaves the process.
variable "resource_group_name" { type = string }
variable "location" { type = string }
variable "name_prefix" { type = string }
variable "subnet_id" { type = string }
variable "private_dns_zone_id" { type = string }
variable "browser_origins" { type = list(string) }

resource "azurerm_storage_account" "vault" {
  name                            = "${var.name_prefix}vault"
  resource_group_name             = var.resource_group_name
  location                        = var.location
  account_tier                    = "Standard"
  account_replication_type        = "ZRS"
  min_tls_version                 = "TLS1_2"
  https_traffic_only_enabled      = true
  shared_access_key_enabled       = false
  allow_nested_items_to_be_public = false
  public_network_access           = "Disabled"
  blob_properties {
    cors_rule {
      allowed_origins    = var.browser_origins
      allowed_methods    = ["GET", "HEAD", "PUT"]
      allowed_headers    = ["content-type"]
      exposed_headers    = ["etag"]
      max_age_in_seconds = 600
    }
  }
  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_storage_account" "wiki" {
  name                            = "${var.name_prefix}wiki"
  resource_group_name             = var.resource_group_name
  location                        = var.location
  account_tier                    = "Standard"
  account_replication_type        = "ZRS"
  min_tls_version                 = "TLS1_2"
  https_traffic_only_enabled      = true
  shared_access_key_enabled       = false
  allow_nested_items_to_be_public = false
  public_network_access           = "Disabled"
  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_storage_container" "vault" {
  for_each              = toset(["quarantine", "clean-vault", "exports"])
  name                  = each.key
  storage_account_id    = azurerm_storage_account.vault.id
  container_access_type = "private"
}

resource "azurerm_storage_container" "wiki_snapshots" {
  name                  = "wiki-snapshots"
  storage_account_id    = azurerm_storage_account.wiki.id
  container_access_type = "private"
}

resource "azurerm_storage_container" "erasures_export" {
  name                  = "erasures-export"
  storage_account_id    = azurerm_storage_account.wiki.id
  container_access_type = "private"
}

resource "azurerm_storage_management_policy" "wiki" {
  storage_account_id = azurerm_storage_account.wiki.id
  rule {
    # the age at which the self-hosted backup deletes its exports: the backups live 30 days, and five more (packages/erasures-export)
    name    = "erasures-export-expiry"
    enabled = true
    filters {
      blob_types   = ["blockBlob"]
      prefix_match = ["erasures-export/"]
    }
    actions {
      base_blob {
        delete_after_days_since_creation_greater_than = 35
      }
    }
  }
}

resource "azurerm_storage_management_policy" "vault" {
  storage_account_id = azurerm_storage_account.vault.id
  rule {
    # the same rule as deploy/selfhost/config/minio-init.sh: these two buckets, and never `clean-vault`
    name    = "one-day-expiry"
    enabled = true
    filters {
      blob_types   = ["blockBlob"]
      prefix_match = ["quarantine/", "exports/"]
    }
    actions {
      base_blob {
        delete_after_days_since_creation_greater_than = 1
      }
    }
  }
}

resource "azurerm_private_endpoint" "account" {
  for_each            = { vault = azurerm_storage_account.vault.id, wiki = azurerm_storage_account.wiki.id }
  name                = "pe-blob-${each.key}"
  resource_group_name = var.resource_group_name
  location            = var.location
  subnet_id           = var.subnet_id
  private_service_connection {
    name                           = "blob"
    private_connection_resource_id = each.value
    subresource_names              = ["blob"]
    is_manual_connection           = false
  }
  private_dns_zone_group {
    name                 = "blob"
    private_dns_zone_ids = [var.private_dns_zone_id]
  }
}

locals {
  private_ips = { for name, endpoint in azurerm_private_endpoint.account : name => one(endpoint.private_service_connection).private_ip_address }
}

output "vault" {
  value = {
    account_id    = azurerm_storage_account.vault.id
    url           = "https://${azurerm_storage_account.vault.primary_blob_host}"
    host          = azurerm_storage_account.vault.primary_blob_host
    private_ip    = local.private_ips["vault"]
    container_ids = { for name, container in azurerm_storage_container.vault : name => container.id }
  }
}
output "wiki" {
  value = {
    url                    = "https://${azurerm_storage_account.wiki.primary_blob_host}"
    private_ip             = local.private_ips["wiki"]
    snapshots_container_id = azurerm_storage_container.wiki_snapshots.id
  }
}
output "erasures" {
  value = {
    url          = "https://${azurerm_storage_account.wiki.primary_blob_host}"
    container_id = azurerm_storage_container.erasures_export.id
  }
}
