# The core. One replica, as on the self-hosted target. TCP ingress: the process keeps its own certificate, signed by the stack CA the edge verifies, so TLS ends in the container.
# [ASSUMPTION, unproven: no Azure account] that TCP ingress passes the TLS bytes through untouched, and that a probe with the HTTPS scheme does not verify the certificate.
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
variable "erasures" {
  description = "The account and the container of the exports of the erasure record."
  type        = object({ url = string, container_id = string })
}
variable "location" { type = string }
variable "origins" { type = object({ site = string, app = string, pay = string, ops = string }) }
variable "sandbox_url" { type = string }
variable "settings" {
  description = "The vendor toggles, the AI settings and the core's own settings (names as in deploy/selfhost/compose.yaml)."
  type        = map(string)
}

locals {
  env = {
    PG_HOST                    = var.postgres.host
    PG_PORT                    = "5432"
    PG_DATABASE                = var.postgres.database
    PG_SSLMODE                 = "verify-full"
    VALKEY_URL                 = var.valkey_url
    AZURE_KEY_VAULT_URL        = var.key_vault.url
    AZURE_CLIENT_ID            = var.identity.client_id
    AZURE_BLOB_ACCOUNT_URL     = var.vault.url
    AZURE_ERASURES_ACCOUNT_URL = var.erasures.url
    APP_PUBLIC_ORIGIN          = var.origins.app
    PUBLIC_SITE_ORIGIN         = var.origins.site
    PAY_PUBLIC_ORIGIN          = var.origins.pay
    OPS_ORIGIN                 = var.origins.ops
    SANDBOX_URL                = var.sandbox_url
    # one job per sandbox replica (modules/app-sandbox)
    SANDBOX_CONCURRENCY = "4"
    DOCUMENT_CHECKING   = "enabled"
  }
  # the app and its one-shot job read the same configuration
  container_env = merge(var.settings, var.mode_facts, local.env)
}

resource "azurerm_role_assignment" "secrets" {
  scope                = var.key_vault.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = var.identity.principal_id
  principal_type       = "ServicePrincipal"
}

# signs a browser's link with a key the account delegates to this identity; no account key exists
resource "azurerm_role_assignment" "blob_delegator" {
  scope                = var.vault.account_id
  role_definition_name = "Storage Blob Delegator"
  principal_id         = var.identity.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "blob_data" {
  for_each             = var.vault.container_ids
  scope                = each.value
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = var.identity.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "erasures_data" {
  scope                = var.erasures.container_id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = var.identity.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_container_app" "this" {
  name                         = "core"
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
    target_port      = 8787
    exposed_port     = 8787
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
      name   = "core"
      image  = var.image
      cpu    = 0.5
      memory = "1Gi"
      dynamic "env" {
        for_each = local.container_env
        content {
          name  = env.key
          value = env.value
        }
      }

      startup_probe {
        transport               = "HTTPS"
        port                    = 8787
        path                    = "/readyz"
        interval_seconds        = 5
        failure_count_threshold = 30
      }
      readiness_probe {
        transport = "HTTPS"
        port      = 8787
        path      = "/readyz"
      }
      liveness_probe {
        transport = "TCP"
        port      = 8787
      }
    }
  }

  # the process reads its secrets before it listens
  depends_on = [azurerm_role_assignment.secrets, azurerm_role_assignment.blob_delegator, azurerm_role_assignment.blob_data, azurerm_role_assignment.erasures_data]
}

# The same image and settings, run by hand after the database was restored and the job `migrate` was told so (`restore-open`): applies the exported erasures again and exits. It has no ingress, and the core
# refuses to start until it has succeeded.
resource "azurerm_container_app_job" "restore_replay" {
  name                         = "restore-replay"
  resource_group_name          = var.resource_group_name
  location                     = var.location
  container_app_environment_id = var.environment_id
  workload_profile_name        = "Consumption"
  replica_timeout_in_seconds   = 1800
  replica_retry_limit          = 0
  manual_trigger_config {}

  identity {
    type         = "UserAssigned"
    identity_ids = [var.identity.id, var.pull.identity_id]
  }
  registry {
    server   = var.pull.server
    identity = var.pull.identity_id
  }
  template {
    container {
      name    = "restore-replay"
      image   = var.image
      command = ["node", "dist-prod/prod-restore-replay.js"]
      cpu     = 0.5
      memory  = "1Gi"
      dynamic "env" {
        for_each = local.container_env
        content {
          name  = env.key
          value = env.value
        }
      }
    }
  }
  depends_on = [azurerm_role_assignment.secrets, azurerm_role_assignment.blob_delegator, azurerm_role_assignment.blob_data, azurerm_role_assignment.erasures_data]
}
