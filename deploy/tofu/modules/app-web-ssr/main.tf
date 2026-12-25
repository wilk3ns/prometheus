# The public site's renderer, beside the edge: no credential but its own TLS key, no route out (its zone reaches core and nothing public).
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
variable "site_origin" { type = string }
variable "wiki_api_origin" { type = string }
variable "stack_ca_pem" {
  description = "The public certificate of the CA that signs the listeners."
  type        = string
}

locals {
  env = {
    AZURE_KEY_VAULT_URL = var.key_vault.url
    AZURE_CLIENT_ID     = var.identity.client_id
    PUBLIC_SITE_ORIGIN  = var.site_origin
    WIKI_API_ORIGIN     = var.wiki_api_origin
    # a file of a secret volume has the name of the secret
    NODE_EXTRA_CA_CERTS = "/run/prometheus/pki/stack-ca"
  }
}

resource "azurerm_role_assignment" "secrets" {
  scope                = var.key_vault.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = var.identity.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_container_app" "this" {
  name                         = "web-ssr"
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
  secret {
    name  = "stack-ca"
    value = var.stack_ca_pem
  }

  ingress {
    external_enabled = false
    transport        = "tcp"
    target_port      = 7111
    exposed_port     = 7111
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
      name         = "pki"
      storage_type = "Secret"
    }

    container {
      name   = "web-ssr"
      image  = var.image
      cpu    = 0.25
      memory = "0.5Gi"
      dynamic "env" {
        for_each = merge(var.mode_facts, local.env)
        content {
          name  = env.key
          value = env.value
        }
      }
      volume_mounts {
        name = "pki"
        path = "/run/prometheus/pki"
      }

      startup_probe {
        transport               = "HTTPS"
        port                    = 7111
        path                    = "/readyz"
        interval_seconds        = 5
        failure_count_threshold = 30
      }
      readiness_probe {
        transport = "HTTPS"
        port      = 7111
        path      = "/readyz"
      }
      liveness_probe {
        transport = "TCP"
        port      = 7111
      }
    }
  }

  # the process reads its secrets before it listens
  depends_on = [azurerm_role_assignment.secrets]
}
