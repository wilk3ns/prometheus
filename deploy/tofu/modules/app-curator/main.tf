# The wiki-curator (ADR-S-T8-16): alone in its environment, no ingress, exactly one replica. The process proves its own network before it reads a secret and every 60 s after: each canary below is an
# address that answers if the rules of nsg-curator are missing. A breach ends the process, the platform starts it again, and the crash loop is the alarm.
#
# Its identity holds the two grants of this file and nothing else. The image-pull identity is attached for the platform alone (`identitySettings.lifecycle = "None"`): this process reads hostile pages and
# has a route to the registry, so a token for it would be usable. azurerm 5.16 cannot say that, which is why both resources are azapi, as in app-sandbox. That the platform then refuses the container a token is
# documented, not measured. [ASSUMPTION]
terraform {
  required_providers {
    azapi = {
      source = "azure/azapi"
    }
  }
}

variable "resource_group_id" { type = string }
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
  # what the app and the probe job have in common
  container_env = [for name, value in merge(var.ai_settings, var.mode_facts, local.env) : { name = name, value = value }]
  identity_ids  = [var.identity.id, var.pull.identity_id]
  pull_only = {
    registries       = [{ server = var.pull.server, identity = var.pull.identity_id }]
    identitySettings = [{ identity = var.pull.identity_id, lifecycle = "None" }]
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

resource "azapi_resource" "this" {
  type      = "Microsoft.App/containerApps@2025-01-01"
  name      = "wiki-curator"
  parent_id = var.resource_group_id
  location  = var.location
  identity {
    type         = "UserAssigned"
    identity_ids = local.identity_ids
  }
  body = {
    properties = {
      environmentId       = var.environment_id
      workloadProfileName = "Consumption"
      configuration       = merge(local.pull_only, { activeRevisionsMode = "Single" })
      template = {
        terminationGracePeriodSeconds = 30
        scale                         = { minReplicas = 1, maxReplicas = 1 }
        containers = [{
          name      = "wiki-curator"
          image     = var.image
          resources = { cpu = 1, memory = "2Gi" }
          env       = local.container_env
        }]
      }
    }
  }

  # the process reads its secrets before it listens
  depends_on = [azurerm_role_assignment.secrets, azurerm_role_assignment.wiki_snapshots]
}

# The same image and settings, run by hand: prints the matrix of what this subnet reaches and exits 0 or 2 (the cutover preflight requires it).
resource "azapi_resource" "egress_probe" {
  type      = "Microsoft.App/jobs@2025-01-01"
  name      = "wiki-curator-egress-probe"
  parent_id = var.resource_group_id
  location  = var.location
  identity {
    type         = "UserAssigned"
    identity_ids = local.identity_ids
  }
  body = {
    properties = {
      environmentId       = var.environment_id
      workloadProfileName = "Consumption"
      configuration = merge(local.pull_only, {
        triggerType         = "Manual"
        manualTriggerConfig = { parallelism = 1, replicaCompletionCount = 1 }
        replicaTimeout      = 120
        replicaRetryLimit   = 0
      })
      template = {
        containers = [{
          name      = "wiki-curator"
          image     = var.image
          command   = ["node", "dist-prod/curator-server-prod.js", "--egress-probe"]
          resources = { cpu = 0.5, memory = "1Gi" }
          env       = local.container_env
        }]
      }
    }
  }
}
