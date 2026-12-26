# The rules of every zone but the curator's. Outbound: what the table names, then nothing. `core` and `ops-api` call vendors by name; the network does not filter those (ADR-S-T8-16, egress map), so they
# carry no Internet rule of their own and only lose the metadata address: the NSG default rule lets them out, and main.tf says through which address. Inbound: only the zone that is meant to call.

locals {
  all_zones    = ["front", "core", "ops-api", "migrate", "sandbox"]
  closed_zones = ["front", "migrate", "sandbox"]

  outbound = {
    front = {
      core       = { cidrs = [local.zone_cidrs["core"]], ports = ["8787", local.ingress_node_ports] }
      ops-api    = { cidrs = [local.zone_cidrs["ops-api"]], ports = ["8788", local.ingress_node_ports] }
      vault-blob = { cidrs = ["${var.private_endpoints.vault_blob}/32"], ports = ["443"] }
      key-vaults = {
        cidrs = ["${var.private_endpoints.key_vaults["edge"]}/32", "${var.private_endpoints.key_vaults["web-ssr"]}/32"]
        ports = ["443"]
      }
    }
    migrate = {
      postgres  = { cidrs = ["${var.private_endpoints.postgres}/32"], ports = ["5432"] }
      key-vault = { cidrs = ["${var.private_endpoints.key_vaults["migrate"]}/32"], ports = ["443"] }
    }
    sandbox = {
      vault-blob = { cidrs = ["${var.private_endpoints.vault_blob}/32"], ports = ["443"] }
    }
  }

  inbound = {
    core    = { from-front = { cidrs = [local.zone_cidrs["front"]], ports = ["8787", local.ingress_node_ports] } }
    ops-api = { from-front = { cidrs = [local.zone_cidrs["front"]], ports = ["8788", local.ingress_node_ports] } }
    sandbox = { from-core = { cidrs = [local.zone_cidrs["core"]], ports = ["8080", local.ingress_node_ports] } }
  }

  # one flat list, so that a zone cannot be given rules by a second mechanism
  zone_rules = concat(
    flatten([for zone, routes in local.outbound : [for index, name in sort(keys(routes)) : {
      zone   = zone, name = "allow-${name}", direction = "Outbound", access = "Allow", protocol = "Tcp", priority = 200 + index
      source = [local.zone_cidrs[zone]], destination = routes[name].cidrs, tag = null, ports = routes[name].ports
    }]]),
    flatten([for zone, routes in local.inbound : [for index, name in sort(keys(routes)) : {
      zone   = zone, name = "allow-${name}", direction = "Inbound", access = "Allow", protocol = "Tcp", priority = 200 + index
      source = routes[name].cidrs, destination = [local.zone_cidrs[zone]], tag = null, ports = routes[name].ports
    }]]),
    flatten([for zone in local.closed_zones : concat(
      [
        {
          zone   = zone, name = "allow-own-subnet", direction = "Outbound", access = "Allow", protocol = "*", priority = 100
          source = [local.zone_cidrs[zone]], destination = [local.zone_cidrs[zone]], tag = null, ports = ["*"]
        },
        {
          zone   = zone, name = "allow-registry", direction = "Outbound", access = "Allow", protocol = "Tcp", priority = 110
          source = [local.zone_cidrs[zone]], destination = [local.registry_cidr], tag = null, ports = ["443"]
        },
        {
          zone   = zone, name = "deny-all", direction = "Outbound", access = "Deny", protocol = "*", priority = 4096
          source = ["*"], destination = null, tag = "*", ports = ["*"]
        },
      ],
      [for index, tag in local.platform_tags : {
        zone   = zone, name = "allow-${replace(tag, ".", "-")}", direction = "Outbound", access = "Allow", protocol = "Tcp", priority = 120 + index
        source = [local.zone_cidrs[zone]], destination = null, tag = tag, ports = ["443"]
      }],
    )]),
    [for zone in ["core", "ops-api"] : {
      zone   = zone, name = "deny-metadata", direction = "Outbound", access = "Deny", protocol = "*", priority = 300
      source = ["*"], destination = null, tag = "AzurePlatformIMDS", ports = ["*"]
    }],
    flatten([for zone in local.all_zones : [
      {
        zone   = zone, name = "allow-own-subnet-in", direction = "Inbound", access = "Allow", protocol = "*", priority = 100
        source = [local.zone_cidrs[zone]], destination = [local.zone_cidrs[zone]], tag = null, ports = ["*"]
      },
      {
        zone   = zone, name = "allow-load-balancer", direction = "Inbound", access = "Allow", protocol = "Tcp", priority = 110
        source = ["AzureLoadBalancer"], destination = [local.zone_cidrs[zone]], tag = null, ports = [local.ingress_node_ports]
      },
      {
        zone   = zone, name = "deny-vnet-in", direction = "Inbound", access = "Deny", protocol = "*", priority = 4096
        source = ["VirtualNetwork"], destination = null, tag = "*", ports = ["*"]
      },
    ]]),
  )
}

resource "azurerm_network_security_group" "zone" {
  for_each            = toset(local.all_zones)
  name                = "nsg-${each.key}"
  resource_group_name = var.resource_group_name
  location            = var.location
}

resource "azurerm_network_security_rule" "zone" {
  for_each                     = { for rule in local.zone_rules : "${rule.zone}-${rule.name}" => rule }
  name                         = each.value.name
  resource_group_name          = var.resource_group_name
  network_security_group_name  = azurerm_network_security_group.zone[each.value.zone].name
  direction                    = each.value.direction
  access                       = each.value.access
  protocol                     = each.value.protocol
  priority                     = each.value.priority
  source_port_range            = "*"
  source_address_prefix        = one(each.value.source)
  destination_address_prefix   = each.value.tag
  destination_address_prefixes = each.value.destination
  destination_port_range       = each.value.ports == ["*"] ? "*" : null
  destination_port_ranges      = each.value.ports == ["*"] ? null : each.value.ports
}

resource "azurerm_subnet_network_security_group_association" "zone" {
  for_each                  = merge({ for zone, subnet in azurerm_subnet.zone : zone => subnet.id }, { sandbox = azurerm_subnet.sandbox.id })
  subnet_id                 = each.value
  network_security_group_id = azurerm_network_security_group.zone[each.key].id
}
