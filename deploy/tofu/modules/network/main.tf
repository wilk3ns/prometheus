# The network of the Azure target (ADR-S-T8-09, ADR-S-T8-16 decision 1). One Container Apps environment per zone, each on its own subnet, because traffic inside an environment may not cross an NSG.
# IPv4 only: there is no IPv6 address space anywhere, so there is no second family to filter.
#
# How a zone reaches the internet, without a NAT gateway: through the outbound public IP that Container Apps manages for every environment. The default outbound access of virtual machines, which new VNets no
# longer have, plays no part: every zone subnet is delegated to `Microsoft.App/environments`, and in a delegated subnet the service manages the way out. The platform may change that IP, so no vendor's
# allow-list may name it; a fixed one would be a NAT gateway on snet-core. [DERIVED from the documentation, not measured: the cutover preflight shows it]
#
#   zone      hosts            may start a connection to
#   front     edge, web-ssr    core, ops-api, the vault account, its two key vaults
#   core      core             any host, through the platform's outbound IP (named vendors are pinned in the application, not here)
#   ops-api   ops-api          the same
#   migrate   the migrate job  Postgres, its key vault
#   curator   the crawler      nsg-curator.tf: any public host on TCP 443, its three stores, nothing else inside
#   sandbox   doc-sandbox      the vault account; its own VNet, because a DNS policy applies to a whole VNet

locals {
  zone_cidrs = {
    front   = "10.60.0.0/27"
    core    = "10.60.0.32/27"
    ops-api = "10.60.0.64/27"
    migrate = "10.60.0.96/27"
    curator = "10.60.0.128/27"
    sandbox = "10.61.0.0/27"
  }
  private_endpoint_cidr = "10.60.1.0/27"
  # alone in its subnet, so a zone can be allowed to pull images without a route to any other private endpoint
  registry_cidr = "10.60.1.32/28"

  # learn.microsoft.com/azure/container-apps/firewall-integration, outbound table of the workload-profiles tab
  platform_tags = ["MicrosoftContainerRegistry", "AzureFrontDoor.FirstParty", "AzureActiveDirectory", "AzureMonitor"]
  # the same page: a TCP app is reached on its exposed port and on a port of this range behind the load balancer
  ingress_node_ports = "30000-32767"
}

resource "azurerm_virtual_network" "main" {
  name                = "vnet-main"
  resource_group_name = var.resource_group_name
  location            = var.location
  address_space       = ["10.60.0.0/20"]
}

resource "azurerm_virtual_network" "sandbox" {
  name                = "vnet-sandbox"
  resource_group_name = var.resource_group_name
  location            = var.location
  address_space       = ["10.61.0.0/24"]
}

resource "azurerm_virtual_network_peering" "main_to_sandbox" {
  name                      = "main-to-sandbox"
  resource_group_name       = var.resource_group_name
  virtual_network_name      = azurerm_virtual_network.main.name
  remote_virtual_network_id = azurerm_virtual_network.sandbox.id
}

resource "azurerm_virtual_network_peering" "sandbox_to_main" {
  name                      = "sandbox-to-main"
  resource_group_name       = var.resource_group_name
  virtual_network_name      = azurerm_virtual_network.sandbox.name
  remote_virtual_network_id = azurerm_virtual_network.main.id
}

resource "azurerm_subnet" "zone" {
  for_each             = toset(["front", "core", "ops-api", "migrate"])
  name                 = "snet-${each.key}"
  resource_group_name  = var.resource_group_name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = [local.zone_cidrs[each.key]]
  delegation {
    name = "container-apps"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_subnet" "curator" {
  name                 = "snet-curator"
  resource_group_name  = var.resource_group_name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = [local.zone_cidrs["curator"]]
  delegation {
    name = "container-apps"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_subnet" "sandbox" {
  name                 = "snet-sandbox"
  resource_group_name  = var.resource_group_name
  virtual_network_name = azurerm_virtual_network.sandbox.name
  address_prefixes     = [local.zone_cidrs["sandbox"]]
  delegation {
    name = "container-apps"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_subnet" "private_endpoints" {
  name                 = "snet-private-endpoints"
  resource_group_name  = var.resource_group_name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = [local.private_endpoint_cidr]
}

resource "azurerm_subnet" "registry" {
  name                 = "snet-registry"
  resource_group_name  = var.resource_group_name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = [local.registry_cidr]
}

# --- private DNS: the public names of the platform services answer with their private endpoints ------------------------------------
resource "azurerm_private_dns_zone" "link" {
  for_each = {
    postgres  = "privatelink.postgres.database.azure.com"
    valkey    = "privatelink.redis.azure.net"
    blob      = "privatelink.blob.core.windows.net"
    key_vault = "privatelink.vaultcore.azure.net"
    registry  = "privatelink.azurecr.io"
  }
  name                = each.value
  resource_group_name = var.resource_group_name
}

resource "azurerm_private_dns_zone_virtual_network_link" "main" {
  for_each            = azurerm_private_dns_zone.link
  name                = "main-${each.key}"
  private_dns_zone_id = each.value.id
  virtual_network_id  = azurerm_virtual_network.main.id
}

resource "azurerm_private_dns_zone_virtual_network_link" "sandbox" {
  for_each            = toset(["blob", "registry"])
  name                = "sandbox-${each.key}"
  private_dns_zone_id = azurerm_private_dns_zone.link[each.key].id
  virtual_network_id  = azurerm_virtual_network.sandbox.id
}
