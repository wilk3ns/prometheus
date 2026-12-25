# The EVALUATED rules of the network module, with an address of its own for every private endpoint. Mocked provider: no network, no account.

mock_provider "azurerm" {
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
}

run "network" {
  command = plan
  module {
    source = "../../modules/network"
  }
  variables {
    resource_group_name = "rg"
    location            = "germanywestcentral"
    valkey_port         = 10000
    private_endpoints = {
      postgres   = "10.60.1.10"
      valkey     = "10.60.1.11"
      vault_blob = "10.60.1.12"
      wiki_blob  = "10.60.1.13"
      key_vaults = { core = "10.60.1.20", ops-api = "10.60.1.21", web-ssr = "10.60.1.22", edge = "10.60.1.23", curator = "10.60.1.24", migrate = "10.60.1.25" }
    }
  }

  assert {
    condition = toset([
      for rule in azurerm_network_security_rule.curator_out : "${rule.destination_address_prefix}:${rule.destination_port_range}"
      if rule.access == "Allow" && can(regex("/32$", rule.destination_address_prefix))
    ]) == toset(["10.60.1.10/32:5432", "10.60.1.11/32:10000", "10.60.1.13/32:443", "10.60.1.24/32:443"])
    error_message = "ADR-S-T8-16: the curator reaches Postgres, the cache, the wiki account and its own key vault, one address each, and never the vault account."
  }
  assert {
    condition     = max([for rule in azurerm_network_security_rule.curator_out : rule.priority if rule.access == "Allow" && rule.name != "allow-public-web"]...) < min([for rule in azurerm_network_security_rule.curator_out : rule.priority if rule.access == "Deny"]...)
    error_message = "ADR-S-T8-16: every inside allow comes before the denies."
  }
  assert {
    condition = alltrue([
      for rule in azurerm_network_security_rule.zone : rule.access != "Allow" || rule.direction != "Outbound" || !contains(["*", "Internet"], coalesce(rule.destination_address_prefix, "-"))
    ])
    error_message = "ADR-S-T8-16: no zone but the curator's has an any-host allow."
  }
  assert {
    condition     = toset([for rule in azurerm_network_security_rule.zone : rule.network_security_group_name if rule.name == "deny-all"]) == toset(["nsg-front", "nsg-migrate", "nsg-sandbox"])
    error_message = "ADR-S-T8-16 egress map: edge and web-ssr, migrate and the sandbox have no route out."
  }
}
