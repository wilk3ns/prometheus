# The cache, TLS only, reachable through its private endpoint only. One node without clustering: the clients are single-node clients and their scripts touch several keys.
# The access key is an attribute of the resource, so the STATE holds it; an operator copies it into the key vaults of the three processes that use it (`valkey-password`).
variable "resource_group_name" { type = string }
variable "location" { type = string }
variable "name_prefix" { type = string }
variable "subnet_id" { type = string }
variable "private_dns_zone_id" { type = string }

resource "azurerm_managed_redis" "cache" {
  name                  = "${var.name_prefix}-cache"
  resource_group_name   = var.resource_group_name
  location              = var.location
  sku_name              = "Balanced_B0"
  public_network_access = "Disabled"
  default_database {
    client_protocol                    = "Encrypted"
    clustering_policy                  = "NoCluster"
    eviction_policy                    = "NoEviction"
    access_keys_authentication_enabled = true
  }
}

resource "azurerm_private_endpoint" "cache" {
  name                = "pe-valkey"
  resource_group_name = var.resource_group_name
  location            = var.location
  subnet_id           = var.subnet_id
  private_service_connection {
    name                           = "cache"
    private_connection_resource_id = azurerm_managed_redis.cache.id
    subresource_names              = ["redisEnterprise"]
    is_manual_connection           = false
  }
  private_dns_zone_group {
    name                 = "cache"
    private_dns_zone_ids = [var.private_dns_zone_id]
  }
}

output "port" { value = one(azurerm_managed_redis.cache.default_database).port }
output "url" { value = "rediss://${azurerm_managed_redis.cache.hostname}:${one(azurerm_managed_redis.cache.default_database).port}" }
output "private_ip" { value = one(azurerm_private_endpoint.cache.private_service_connection).private_ip_address }
