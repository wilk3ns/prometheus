# One key vault per process (ADR-S-T8-09, per-identity access): the self-hosted target gives every service its own secret directory, and names such as `http_tls_key_pem` mean a different key in each.
# The grant to read a vault is made where the reader is defined (`modules/app-*`), so what an identity may do is one page.
#
# Secret VALUES are never in this configuration: an operator writes them (names with `_` as `-`), so neither a variable file nor the state holds one.
variable "resource_group_name" { type = string }
variable "location" { type = string }
variable "tenant_id" { type = string }
variable "name_prefix" { type = string }
variable "subnet_id" { type = string }
variable "private_dns_zone_id" { type = string }

resource "azurerm_key_vault" "service" {
  for_each                      = toset(["core", "ops-api", "web-ssr", "edge", "curator", "migrate"])
  name                          = "${var.name_prefix}-${each.key}"
  resource_group_name           = var.resource_group_name
  location                      = var.location
  tenant_id                     = var.tenant_id
  sku_name                      = "standard"
  rbac_authorization_enabled    = true
  purge_protection_enabled      = true
  soft_delete_retention_days    = 90
  public_network_access_enabled = false
}

resource "azurerm_private_endpoint" "vault" {
  for_each            = azurerm_key_vault.service
  name                = "pe-kv-${each.key}"
  resource_group_name = var.resource_group_name
  location            = var.location
  subnet_id           = var.subnet_id
  private_service_connection {
    name                           = "vault"
    private_connection_resource_id = each.value.id
    subresource_names              = ["vault"]
    is_manual_connection           = false
  }
  private_dns_zone_group {
    name                 = "vault"
    private_dns_zone_ids = [var.private_dns_zone_id]
  }
}

output "service" {
  value = { for name, vault in azurerm_key_vault.service : name => { id = vault.id, url = trimsuffix(vault.vault_uri, "/") } }
}
output "private_ips" {
  value = { for name, endpoint in azurerm_private_endpoint.vault : name => one(endpoint.private_service_connection).private_ip_address }
}
