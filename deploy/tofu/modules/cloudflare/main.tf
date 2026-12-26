# Cloudflare in front of the edge, with what the Free plan has: proxied records, strict TLS to the origin, one origin rule. No page rule, no paid WAF, and no country rule of any kind (founder directive:
# anyone anywhere can pay; location never gates a payment). Features that rewrite HTML are off, because the pages carry hashed inline blocks under a strict CSP.
terraform {
  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
    }
  }
}

variable "zone_id" { type = string }
variable "public_base_domain" { type = string }
variable "edge_fqdn" { type = string }
variable "edge_port" { type = number }

locals {
  # the hosts the edge serves (deploy/edge/matrix.mjs servedHosts)
  hosts = concat([var.public_base_domain], [for name in ["www", "app", "pay", "ops", "blob", "hooks"] : "${name}.${var.public_base_domain}"])
  settings = {
    ssl                      = "strict"
    min_tls_version          = "1.2"
    always_use_https         = "on"
    ip_geolocation           = "on"
    email_obfuscation        = "off"
    rocket_loader            = "off"
    automatic_https_rewrites = "off"
  }
}

resource "cloudflare_dns_record" "host" {
  for_each = toset(local.hosts)
  zone_id  = var.zone_id
  name     = each.key
  type     = "CNAME"
  content  = var.edge_fqdn
  proxied  = true
  ttl      = 1
}

resource "cloudflare_zone_setting" "setting" {
  for_each   = local.settings
  zone_id    = var.zone_id
  setting_id = each.key
  value      = each.value
}

# the edge is published on a port the built-in ingress does not own
resource "cloudflare_ruleset" "origin_port" {
  zone_id = var.zone_id
  name    = "origin port of the edge"
  kind    = "zone"
  phase   = "http_request_origin"
  rules = [{
    action            = "route"
    description       = "send every host to the port the edge is published on"
    expression        = "true"
    enabled           = true
    action_parameters = { origin = { port = var.edge_port } }
  }]
}
