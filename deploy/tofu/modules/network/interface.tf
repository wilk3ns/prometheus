variable "resource_group_name" { type = string }
variable "location" { type = string }

variable "private_endpoints" {
  description = "Address of every private endpoint a zone may be allowed to reach, by name (the modules that create them export it)."
  type = object({
    postgres   = string
    valkey     = string
    vault_blob = string
    wiki_blob  = string
    key_vaults = map(string)
  })
}

variable "valkey_port" { type = number }

output "main_vnet_id" { value = azurerm_virtual_network.main.id }
output "sandbox_vnet_id" { value = azurerm_virtual_network.sandbox.id }
output "private_endpoint_subnet_id" { value = azurerm_subnet.private_endpoints.id }
output "registry_subnet_id" { value = azurerm_subnet.registry.id }
output "front_subnet_cidr" { value = local.zone_cidrs["front"] }

output "zone_subnet_ids" {
  description = "Subnet of each Container Apps environment. A consumer waits for the rules: an environment never exists on an unfiltered subnet."
  value = merge(
    { for zone, subnet in azurerm_subnet.zone : zone => subnet.id },
    { sandbox = azurerm_subnet.sandbox.id, curator = azurerm_subnet.curator.id },
  )
  depends_on = [
    azurerm_network_security_rule.zone,
    azurerm_network_security_rule.curator_out,
    azurerm_subnet_network_security_group_association.zone,
    azurerm_subnet_network_security_group_association.curator,
  ]
}

output "private_dns_zone_ids" {
  value = { for name, zone in azurerm_private_dns_zone.link : name => zone.id }
  # an endpoint whose name does not resolve in the VNet yet is not usable
  depends_on = [azurerm_private_dns_zone_virtual_network_link.main, azurerm_private_dns_zone_virtual_network_link.sandbox]
}
