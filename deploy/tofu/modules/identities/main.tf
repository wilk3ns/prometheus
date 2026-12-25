# One managed identity per process that reads something. The sandbox has none (ADR-S-T8-09): it gets a signed link per job and nothing to ask with.
variable "resource_group_name" { type = string }
variable "location" { type = string }

resource "azurerm_user_assigned_identity" "service" {
  for_each            = toset(["core", "ops-api", "web-ssr", "edge", "curator", "migrate"])
  name                = "id-${each.key}"
  resource_group_name = var.resource_group_name
  location            = var.location
}

output "service" {
  value = { for name, identity in azurerm_user_assigned_identity.service : name => {
    id           = identity.id
    client_id    = identity.client_id
    principal_id = identity.principal_id
  } }
}
