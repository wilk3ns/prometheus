# The back office API, in an environment of its own: "external" there means the VNet, and the NSG lets only the edge in. TLS ends in the container (see modules/app-core).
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
variable "postgres" {
  type = object({ host = string, database = string, admin_login = string })
}
variable "valkey_url" { type = string }
variable "vault" {
  type = object({ account_id = string, url = string, container_ids = map(string) })
}
variable "ops_origin" { type = string }

locals {
  env = {
    # no password in it: the process joins the one of its key vault in memory
    OPS_API_SERVER_DATABASE_URL = "postgresql://ops_api_server@${var.postgres.host}:5432/${var.postgres.database}"
    PG_SSLMODE                  = "verify-full"
    VALKEY_URL                  = var.valkey_url
    AZURE_KEY_VAULT_URL         = var.key_vault.url
    AZURE_CLIENT_ID             = var.identity.client_id
    AZURE_BLOB_ACCOUNT_URL      = var.vault.url
    OPS_ORIGIN                  = var.ops_origin
  }
}

resource "azurerm_role_assignment" "secrets" {
  scope                = var.key_vault.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = var.identity.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "blob_delegator" {
  scope                = var.vault.account_id
  role_definition_name = "Storage Blob Delegator"
  principal_id         = var.identity.principal_id
  principal_type       = "ServicePrincipal"
}

# read-only, and the sanitised documents only (the `ops-read` user of the self-hosted target)
resource "azurerm_role_assignment" "clean_vault_reader" {
  scope                = var.vault.container_ids["clean-vault"]
  role_definition_name = "Storage Blob Data Reader"
  principal_id         = var.identity.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_container_app" "this" {
  name                         = "ops-api"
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

  ingress {
    external_enabled = true
    transport        = "tcp"
    target_port      = 8788
    exposed_port     = 8788
    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }

  template {
    min_replicas                     = 1
    max_replicas                     = 1
    termination_grace_period_seconds = 30

    container {
      name   = "ops-api"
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

      startup_probe {
        transport               = "HTTPS"
        port                    = 8788
        path                    = "/readyz"
        interval_seconds        = 5
        failure_count_threshold = 30
      }
      readiness_probe {
        transport = "HTTPS"
        port      = 8788
        path      = "/readyz"
      }
      liveness_probe {
        transport = "TCP"
        port      = 8788
      }
    }
  }

  # the process reads its secrets before it listens
  depends_on = [azurerm_role_assignment.secrets, azurerm_role_assignment.blob_delegator, azurerm_role_assignment.clean_vault_reader]
}
