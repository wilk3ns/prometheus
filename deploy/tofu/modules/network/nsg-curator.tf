# What the crawler may reach (ADR-S-T8-16 decision 1): any PUBLIC host on TCP 443, its own three stores and its key vault, and nothing else inside. The numbers are the order of the decision.
# Two rows are not in the decision's list and come from the page it tells P16 to copy ("Securing a custom VNET", workload profiles): the environment's own subnet and the image registry. Nothing but
# the crawler lives in that subnet, and the registry is alone in its own.
#
# 168.63.129.16 and its service tag must never appear in a rule: the environment stops working without the platform's DNS, which an NSG does not touch unless that tag is named.

locals {
  curator_out = {
    allow-own-subnet = { priority = 100, access = "Allow", protocol = "*", ports = "*", to = [local.zone_cidrs["curator"]] }
    allow-registry   = { priority = 110, access = "Allow", protocol = "Tcp", ports = "443", to = [local.registry_cidr] }
    allow-postgres   = { priority = 120, access = "Allow", protocol = "Tcp", ports = "5432", to = ["${var.private_endpoints.postgres}/32"] }
    allow-valkey     = { priority = 121, access = "Allow", protocol = "Tcp", ports = tostring(var.valkey_port), to = ["${var.private_endpoints.valkey}/32"] }
    allow-wiki-blob  = { priority = 122, access = "Allow", protocol = "Tcp", ports = "443", to = ["${var.private_endpoints.wiki_blob}/32"] }
    allow-key-vault  = { priority = 123, access = "Allow", protocol = "Tcp", ports = "443", to = ["${var.private_endpoints.key_vaults["curator"]}/32"] }
    allow-mcr        = { priority = 130, access = "Allow", protocol = "Tcp", ports = "443", to = ["MicrosoftContainerRegistry"] }
    allow-front-door = { priority = 131, access = "Allow", protocol = "Tcp", ports = "443", to = ["AzureFrontDoor.FirstParty"] }
    allow-entra      = { priority = 132, access = "Allow", protocol = "Tcp", ports = "443", to = ["AzureActiveDirectory"] }
    allow-monitor    = { priority = 133, access = "Allow", protocol = "Tcp", ports = "443", to = ["AzureMonitor"] }
    deny-metadata    = { priority = 200, access = "Deny", protocol = "*", ports = "*", to = ["AzurePlatformIMDS"] }
    deny-udp         = { priority = 210, access = "Deny", protocol = "Udp", ports = "*", to = ["*"] }
    deny-vnet        = { priority = 220, access = "Deny", protocol = "*", ports = "*", to = ["VirtualNetwork"] }
    deny-private     = { priority = 221, access = "Deny", protocol = "*", ports = "*", to = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16"] }
    allow-public-web = { priority = 300, access = "Allow", protocol = "Tcp", ports = "443", to = ["Internet"] }
    deny-all         = { priority = 4096, access = "Deny", protocol = "*", ports = "*", to = ["*"] }
  }
}

resource "azurerm_network_security_group" "curator" {
  name                = "nsg-curator"
  resource_group_name = var.resource_group_name
  location            = var.location
}

resource "azurerm_network_security_rule" "curator_out" {
  for_each                     = local.curator_out
  name                         = each.key
  resource_group_name          = var.resource_group_name
  network_security_group_name  = azurerm_network_security_group.curator.name
  direction                    = "Outbound"
  access                       = each.value.access
  protocol                     = each.value.protocol
  priority                     = each.value.priority
  source_port_range            = "*"
  source_address_prefix        = "*"
  destination_port_range       = each.value.ports
  destination_address_prefix   = length(each.value.to) == 1 ? one(each.value.to) : null
  destination_address_prefixes = length(each.value.to) == 1 ? null : each.value.to
}

# nobody calls the crawler
resource "azurerm_network_security_rule" "curator_in" {
  name                        = "deny-vnet-in"
  resource_group_name         = var.resource_group_name
  network_security_group_name = azurerm_network_security_group.curator.name
  direction                   = "Inbound"
  access                      = "Deny"
  protocol                    = "*"
  priority                    = 4096
  source_port_range           = "*"
  source_address_prefix       = "VirtualNetwork"
  destination_port_range      = "*"
  destination_address_prefix  = "*"
}

resource "azurerm_subnet_network_security_group_association" "curator" {
  subnet_id                 = azurerm_subnet.curator.id
  network_security_group_id = azurerm_network_security_group.curator.id
}
