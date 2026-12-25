# The edge container: the SAME image as the self-hosted edge, serving the public site, the app, pay., ops. and blob. (condition 694), and the only thing the internet reaches.
#
# TLS ends in the container with the origin certificate, so the ingress is TCP. Ports 80 and 443 of an environment belong to its built-in HTTP ingress, so the edge is published on 8443 and Cloudflare is
# told that port (modules/cloudflare).
# Only Cloudflare's ranges may connect. What the edge then sees as its peer is the platform's ingress, not Cloudflare: EDGE_TRUSTED_PROXY_CIDRS is this environment's subnet, which is safe only while the
# restriction above holds. [ASSUMPTION, unproven: no Azure account] that an IP restriction applies to TCP ingress and sees the real client, and that the peer address is in the subnet. The cutover must
# connect from an address that is not Cloudflare's, with a forged `cf-ipcountry`, and be dropped.
variable "resource_group_name" { type = string }
variable "environment_id" { type = string }
variable "image" { type = string }
variable "pull" {
  type = object({ server = string, identity_id = string })
}
variable "identity" {
  type = object({ id = string, client_id = string, principal_id = string })
}
variable "key_vault" {
  type = object({ id = string, url = string })
}
variable "mode_facts" {
  description = "The mode facts of the whole deployment, one map for every process (envs/prod/main.tf)."
  type        = map(string)
}
variable "settings" {
  description = "The vendor toggles and the public values of the web apps."
  type        = map(string)
}
variable "stack_ca_pem" {
  description = "The public certificate of the CA that signs the listeners behind the edge."
  type        = string
}
variable "trusted_proxy_cidrs" { type = list(string) }
variable "upstreams" {
  type = object({ core = string, ops_api = string, ssr = string, blob = string })
}

locals {
  # deploy/edge/trust.mjs CLOUDFLARE_RANGES.v4, pinned on 2026-12-16; policy.test.mjs keeps the two equal. There is no IPv6 here, so its v6 ranges have nothing to reach.
  cloudflare_ipv4 = [
    "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
    "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  ]
  env = {
    EDGE_TLS_CERT_FILE       = "/run/prometheus/mounted/edge-tls-cert"
    EDGE_TLS_KEY_FILE        = "/run/prometheus/key/edge-tls-key"
    EDGE_UPSTREAM_CA_FILE    = "/run/prometheus/mounted/stack-ca"
    EDGE_UPSTREAM_CORE       = var.upstreams.core
    EDGE_UPSTREAM_OPS_API    = var.upstreams.ops_api
    EDGE_UPSTREAM_SSR        = var.upstreams.ssr
    EDGE_UPSTREAM_BLOB       = var.upstreams.blob
    EDGE_TRUSTED_PROXY_CIDRS = join(",", var.trusted_proxy_cidrs)
  }
  # the image owns no writable path; on the self-hosted target these are tmpfs mounts
  writable = { run-edge = "/run/edge", data = "/data", config = "/config", tmp = "/tmp" }
}

resource "azurerm_role_assignment" "secrets" {
  scope                = var.key_vault.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = var.identity.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_container_app" "this" {
  name                         = "edge"
  resource_group_name          = var.resource_group_name
  container_app_environment_id = var.environment_id
  revision_mode                = "Single"
  workload_profile_name        = "Consumption"

  identity {
    type         = "UserAssigned"
    identity_ids = [var.identity.id, var.pull.identity_id]
  }
  registry {
    server   = var.pull.server
    identity = var.pull.identity_id
  }
  dynamic "secret" {
    for_each = toset(["edge-tls-cert", "edge-tls-key"])
    content {
      name                = secret.key
      key_vault_secret_id = "${var.key_vault.url}/secrets/${secret.key}"
      identity            = var.identity.id
    }
  }
  secret {
    name  = "stack-ca"
    value = var.stack_ca_pem
  }

  ingress {
    external_enabled = true
    transport        = "tcp"
    target_port      = 8443
    exposed_port     = 8443
    dynamic "ip_security_restriction" {
      for_each = local.cloudflare_ipv4
      content {
        name             = "cloudflare-${ip_security_restriction.key}"
        action           = "Allow"
        ip_address_range = ip_security_restriction.value
      }
    }
    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }

  template {
    min_replicas                     = 1
    max_replicas                     = 1
    termination_grace_period_seconds = 30

    volume {
      name         = "mounted"
      storage_type = "Secret"
    }
    volume {
      name         = "key"
      storage_type = "EmptyDir"
    }
    dynamic "volume" {
      for_each = local.writable
      content {
        name         = volume.key
        storage_type = "EmptyDir"
      }
    }

    # the edge refuses a key file that others can read, and the mode of a mounted secret is the platform's: this makes the 0400 copy. [ASSUMPTION] that an EmptyDir is writable by the image's user
    init_container {
      name    = "seal-key"
      image   = var.image
      cpu     = 0.25
      memory  = "0.5Gi"
      command = ["node", "-e", "const fs=require('node:fs');fs.rmSync('/run/prometheus/key/edge-tls-key',{force:true});fs.writeFileSync('/run/prometheus/key/edge-tls-key',fs.readFileSync('/run/prometheus/mounted/edge-tls-key'),{mode:0o400})"]
      volume_mounts {
        name = "mounted"
        path = "/run/prometheus/mounted"
      }
      volume_mounts {
        name = "key"
        path = "/run/prometheus/key"
      }
    }

    container {
      name   = "edge"
      image  = var.image
      cpu    = 0.25
      memory = "0.5Gi"
      dynamic "env" {
        for_each = merge(var.settings, var.mode_facts, local.env)
        content {
          name  = env.key
          value = env.value
        }
      }
      volume_mounts {
        name = "mounted"
        path = "/run/prometheus/mounted"
      }
      volume_mounts {
        name = "key"
        path = "/run/prometheus/key"
      }
      dynamic "volume_mounts" {
        for_each = local.writable
        content {
          name = volume_mounts.key
          path = volume_mounts.value
        }
      }

      # the health answer of the process listens on loopback, so the platform can only see the port
      startup_probe {
        transport               = "TCP"
        port                    = 8443
        interval_seconds        = 5
        failure_count_threshold = 30
      }
      readiness_probe {
        transport = "TCP"
        port      = 8443
      }
      liveness_probe {
        transport = "TCP"
        port      = 8443
      }
    }
  }

  # the process reads its secrets before it listens
  depends_on = [azurerm_role_assignment.secrets]
}

output "fqdn" { value = one(azurerm_container_app.this.ingress).fqdn }
