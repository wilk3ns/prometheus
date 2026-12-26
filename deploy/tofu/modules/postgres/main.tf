# Postgres 17, reachable through its private endpoint only, TLS required.
#
# UNPROVEN ON AZURE: migration 0041 makes the NOLOGIN role `ops_l0_watchdog` and runs `GRANT pg_signal_backend TO ops_l0_watchdog` as the migrating login. Here that login is the server admin, a member of
# `azure_pg_admin` and not a superuser; Postgres 16 and later let it grant a predefined role only if it holds that role WITH ADMIN OPTION, and nothing here can show whether Azure gives it that. If the grant
# is refused the migrate job fails on 0041 and nothing after it runs. The cutover preflight (P17) must check the membership before traffic; the fallback is the architect's.
variable "resource_group_name" { type = string }
variable "location" { type = string }
variable "name_prefix" { type = string }
variable "subnet_id" { type = string }
variable "private_dns_zone_id" { type = string }
variable "admin_password" {
  type      = string
  sensitive = true
  ephemeral = true
}
variable "admin_password_version" { type = number }

locals {
  settings = {
    require_secure_transport = "ON"
    ssl_min_protocol_version = "TLSv1.2"
    # `CREATE EXTENSION` of the migrations; Azure refuses one that is not on this list
    "azure.extensions" = "BTREE_GIST,PGCRYPTO,PG_TRGM,VECTOR"
  }
}

resource "azurerm_postgresql_flexible_server" "main" {
  name                              = "${var.name_prefix}-pg"
  resource_group_name               = var.resource_group_name
  location                          = var.location
  version                           = "17"
  sku_name                          = "GP_Standard_D2ds_v5"
  storage_mb                        = 65536
  backup_retention_days             = 35
  public_network_access_enabled     = false
  administrator_login               = "prometheus_admin"
  administrator_password_wo         = var.admin_password
  administrator_password_wo_version = var.admin_password_version
  authentication {
    password_auth_enabled         = true
    active_directory_auth_enabled = false
  }
  lifecycle {
    prevent_destroy = true
    ignore_changes  = [zone]
  }
}

resource "azurerm_postgresql_flexible_server_configuration" "setting" {
  for_each  = local.settings
  server_id = azurerm_postgresql_flexible_server.main.id
  name      = each.key
  value     = each.value
}

resource "azurerm_postgresql_flexible_server_database" "prometheus" {
  name      = "prometheus"
  server_id = azurerm_postgresql_flexible_server.main.id
  charset   = "UTF8"
  collation = "en_US.utf8"
  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_private_endpoint" "postgres" {
  name                = "pe-postgres"
  resource_group_name = var.resource_group_name
  location            = var.location
  subnet_id           = var.subnet_id
  private_service_connection {
    name                           = "postgres"
    private_connection_resource_id = azurerm_postgresql_flexible_server.main.id
    subresource_names              = ["postgresqlServer"]
    is_manual_connection           = false
  }
  private_dns_zone_group {
    name                 = "postgres"
    private_dns_zone_ids = [var.private_dns_zone_id]
  }
}

output "connection" {
  value = {
    host        = azurerm_postgresql_flexible_server.main.fqdn
    database    = azurerm_postgresql_flexible_server_database.prometheus.name
    admin_login = azurerm_postgresql_flexible_server.main.administrator_login
  }
  depends_on = [azurerm_postgresql_flexible_server_configuration.setting]
}
output "private_ip" { value = one(azurerm_private_endpoint.postgres.private_service_connection).private_ip_address }
