# The migrations, run by hand before an app starts, from a zone that reaches Postgres and its own key vault only. It verifies the server against the public roots of the image: Azure's certificate is not
# signed by the stack CA. On `pg_signal_backend` see modules/postgres.
variable "resource_group_name" { type = string }
variable "location" { type = string }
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

locals {
  env = {
    PG_HOST             = var.postgres.host
    PG_PORT             = "5432"
    PG_DATABASE         = var.postgres.database
    PG_ADMIN_USER       = var.postgres.admin_login
    PG_SSLROOTCERT      = "/etc/ssl/certs/ca-certificates.crt"
    AZURE_KEY_VAULT_URL = var.key_vault.url
    AZURE_CLIENT_ID     = var.identity.client_id
  }
}

resource "azurerm_role_assignment" "secrets" {
  scope                = var.key_vault.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = var.identity.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_container_app_job" "this" {
  name                         = "migrate"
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
      name   = "migrate"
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
    }
  }
  depends_on = [azurerm_role_assignment.secrets]
}
