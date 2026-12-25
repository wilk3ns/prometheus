# The wiki-curator (ADR-S-T8-16): alone in its environment, no ingress, exactly one replica. The process proves its own network before it reads a secret and every 60 s after: each canary below is an
# address that answers if the rules of nsg-curator are missing. A breach ends the process, the platform starts it again, and the crash loop is the alarm.
#
# Its identity holds the two grants of this file and nothing else. [ASSUMPTION] The image-pull identity is attached to the app as well; the provider cannot mark it "platform only" yet
# (`identitySettings.lifecycle = None`), so code in the container could ask for a token that may pull images and do nothing else.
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
variable "valkey_url" { type = string }
variable "wiki" {
  type = object({ url = string, snapshots_container_id = string })
}
variable "ai_settings" { type = map(string) }
variable "egress_deny_canaries" {
  description = "ip:port of inside addresses that must time out from this subnet (at least two)."
  type        = list(string)
  validation {
    condition     = length(distinct(var.egress_deny_canaries)) >= 2
    error_message = "At least two different canaries: the process refuses to start with fewer."
  }
}

locals {
  env = {
    PG_HOST                = var.postgres.host
    PG_PORT                = "5432"
    PG_DATABASE            = var.postgres.database
    PG_SSLMODE             = "verify-full"
    VALKEY_URL             = var.valkey_url
    AZURE_KEY_VAULT_URL    = var.key_vault.url
    AZURE_CLIENT_ID        = var.identity.client_id
    AZURE_BLOB_ACCOUNT_URL = var.wiki.url
    EGRESS_DENY_CANARIES   = join(",", var.egress_deny_canaries)
  }
}

resource "azurerm_role_assignment" "secrets" {
  scope                = var.key_vault.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = var.identity.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "wiki_snapshots" {
  scope                = var.wiki.snapshots_container_id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = var.identity.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_container_app" "this" {
  name                         = "wiki-curator"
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

  template {
    min_replicas                     = 1
    max_replicas                     = 1
    termination_grace_period_seconds = 30

    container {
      name   = "wiki-curator"
      image  = var.image
      cpu    = 1
      memory = "2Gi"
      dynamic "env" {
        for_each = merge(var.ai_settings, var.mode_facts, local.env)
        content {
          name  = env.key
          value = env.value
        }
      }
    }
  }

  # the process reads its secrets before it listens
  depends_on = [azurerm_role_assignment.secrets, azurerm_role_assignment.wiki_snapshots]
}

# The same image and settings, run by hand: prints the matrix of what this subnet reaches and exits 0 or 2 (the cutover preflight requires it).
resource "azurerm_container_app_job" "egress_probe" {
  name                         = "wiki-curator-egress-probe"
  resource_group_name          = var.resource_group_name
  location                     = var.location
  container_app_environment_id = var.environment_id
  workload_profile_name        = "Consumption"
  replica_timeout_in_seconds   = 120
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
      name    = "wiki-curator"
      image   = var.image
      command = ["node", "dist-prod/curator-server-prod.js", "--egress-probe"]
      cpu     = 0.5
      memory  = "1Gi"
      dynamic "env" {
        for_each = merge(var.ai_settings, var.mode_facts, local.env)
        content {
          name  = env.key
          value = env.value
        }
      }
    }
  }
}
