# One Container Apps environment on one subnet. `internal` puts its load balancer inside the VNet: an app that is "external" there is reachable from the VNet, never from the internet.
variable "resource_group_name" { type = string }
variable "location" { type = string }
variable "name" { type = string }
variable "subnet_id" { type = string }
variable "internal" { type = bool }
variable "log_analytics_workspace_id" { type = string }

resource "azurerm_container_app_environment" "this" {
  name                           = var.name
  resource_group_name            = var.resource_group_name
  location                       = var.location
  infrastructure_subnet_id       = var.subnet_id
  internal_load_balancer_enabled = var.internal
  public_network_access          = var.internal ? "Disabled" : "Enabled"
  logs_destination               = "log-analytics"
  log_analytics_workspace_id     = var.log_analytics_workspace_id
  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
}

output "id" { value = azurerm_container_app_environment.this.id }
output "static_ip" { value = azurerm_container_app_environment.this.static_ip_address }
