# The registry the SAME image digests are pushed to. Premium only for its private endpoint: with it no zone needs the regional storage tag, which would be a route out of the sandbox to any storage account.
# The pull identity may pull and do nothing else; no service identity is used for it.
variable "resource_group_name" { type = string }
variable "location" { type = string }
variable "name_prefix" { type = string }
variable "subnet_id" { type = string }
variable "private_dns_zone_id" { type = string }

resource "azurerm_container_registry" "images" {
  name                = "${var.name_prefix}images"
  resource_group_name = var.resource_group_name
  location            = var.location
  sku                 = "Premium"
  admin_enabled       = false
}

resource "azurerm_user_assigned_identity" "pull" {
  name                = "id-image-pull"
  resource_group_name = var.resource_group_name
  location            = var.location
}

resource "azurerm_role_assignment" "pull" {
  scope                = azurerm_container_registry.images.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.pull.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_private_endpoint" "registry" {
  name                = "pe-registry"
  resource_group_name = var.resource_group_name
  location            = var.location
  subnet_id           = var.subnet_id
  private_service_connection {
    name                           = "registry"
    private_connection_resource_id = azurerm_container_registry.images.id
    subresource_names              = ["registry"]
    is_manual_connection           = false
  }
  private_dns_zone_group {
    name                 = "registry"
    private_dns_zone_ids = [var.private_dns_zone_id]
  }
}

output "pull" {
  description = "How an app pulls: the server and the identity that may."
  value = {
    server      = azurerm_container_registry.images.login_server
    identity_id = azurerm_user_assigned_identity.pull.id
  }
  depends_on = [azurerm_role_assignment.pull, azurerm_private_endpoint.registry]
}
