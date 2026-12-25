# The document sandbox and the virus scanner, in their own environment and VNet: no secret, no identity the code can use, no name to resolve, no route out.
# The app resources are azapi because they need two things azurerm 5.16 cannot say: `identitySettings.lifecycle = "None"` (the pull identity exists for the platform and gives the container no token) and the
# file name of a mounted secret.
#
# UPLOAD GAP: the sandbox writes its result with a PUT to the signed link, and Azure needs the header `x-ms-blob-type` on that PUT. The image does not send it (05-refactor-proposals.md, 2026-12-25); until
# the architect decides, a document check on Azure is refused by the store.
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
variable "vnet_id" { type = string }
variable "pull" {
  type = object({ server = string, identity_id = string })
}
variable "images" {
  type = object({ sandbox = string, clamav = string, guard = string })
}
variable "job_public_jwk" {
  description = "The PUBLIC half of the key that signs the jobs."
  type        = string
}
variable "vault_blob_host" { type = string }
variable "clamd_conf" { type = string }
variable "guard_script" { type = string }

locals {
  container_apps = "Microsoft.App/containerApps@2025-01-01"
  pull_only = {
    registries       = [{ server = var.pull.server, identity = var.pull.identity_id }]
    identitySettings = [{ identity = var.pull.identity_id, lifecycle = "None" }]
  }
}

# --- names: a policy covers the whole VNet, so everything is blocked but what the platform itself needs to pull an image and the one store ------------------------------------------------
resource "azapi_resource" "dns_policy" {
  type      = "Microsoft.Network/dnsResolverPolicies@2025-05-01"
  name      = "dnspol-sandbox"
  parent_id = var.resource_group_id
  location  = var.location
}

resource "azapi_resource" "dns_domains" {
  for_each = {
    everything = ["."]
    # [ASSUMPTION] the names an environment needs to start; the environment's own DNS log is the way to correct the list
    platform = ["${var.vault_blob_host}.", "${var.pull.server}.", "azurecr.io.", "mcr.microsoft.com.", "login.microsoftonline.com."]
  }
  type      = "Microsoft.Network/dnsResolverDomainLists@2025-05-01"
  name      = "dnslist-sandbox-${each.key}"
  parent_id = var.resource_group_id
  location  = var.location
  body = {
    properties = { domains = each.value }
  }
}

resource "azapi_resource" "dns_rule" {
  for_each = {
    platform   = { priority = 100, action = "Allow" }
    everything = { priority = 1000, action = "Block" }
  }
  type      = "Microsoft.Network/dnsResolverPolicies/dnsSecurityRules@2025-05-01"
  name      = "rule-${each.key}"
  parent_id = azapi_resource.dns_policy.id
  location  = var.location
  body = {
    properties = {
      priority               = each.value.priority
      action                 = { actionType = each.value.action }
      dnsResolverDomainLists = [{ id = azapi_resource.dns_domains[each.key].id }]
      dnsSecurityRuleState   = "Enabled"
    }
  }
}

resource "azapi_resource" "dns_link" {
  type      = "Microsoft.Network/dnsResolverPolicies/virtualNetworkLinks@2025-05-01"
  name      = "link-sandbox"
  parent_id = azapi_resource.dns_policy.id
  location  = var.location
  body = {
    properties = { virtualNetwork = { id = var.vnet_id } }
  }
  depends_on = [azapi_resource.dns_rule]
}

# --- the scanner: clamd listens on loopback only, so the guard in the same replica is the one way to it. Signatures are the image's: the runbook moves the digest once a month. ------------
resource "azapi_resource" "clamd" {
  type      = local.container_apps
  name      = "clamd-guard"
  parent_id = var.resource_group_id
  location  = var.location
  identity {
    type         = "UserAssigned"
    identity_ids = [var.pull.identity_id]
  }
  body = {
    properties = {
      environmentId       = var.environment_id
      workloadProfileName = "Consumption"
      configuration = merge(local.pull_only, {
        activeRevisionsMode = "Single"
        ingress             = { external = false, transport = "tcp", targetPort = 3311, exposedPort = 3310 }
        secrets             = [{ name = "clamd-conf", value = var.clamd_conf }, { name = "guard-script", value = var.guard_script }]
      })
      template = {
        terminationGracePeriodSeconds = 30
        scale                         = { minReplicas = 1, maxReplicas = 1 }
        volumes = [
          { name = "conf", storageType = "Secret", secrets = [{ secretRef = "clamd-conf", path = "clamd.conf" }] },
          { name = "guard", storageType = "Secret", secrets = [{ secretRef = "guard-script", path = "guard.mjs" }] },
          { name = "tmp", storageType = "EmptyDir" },
        ]
        containers = [
          {
            name         = "clamd"
            image        = var.images.clamav
            command      = ["clamd", "--foreground", "--config-file=/etc/clamd/clamd.conf"]
            resources    = { cpu = 1.5, memory = "3Gi" }
            volumeMounts = [{ volumeName = "conf", mountPath = "/etc/clamd" }, { volumeName = "tmp", mountPath = "/tmp" }]
          },
          {
            name         = "guard"
            image        = var.images.guard
            command      = ["node", "/etc/clamd-guard/guard.mjs"]
            resources    = { cpu = 0.25, memory = "0.5Gi" }
            env          = [{ name = "GUARD_PORT", value = "3311" }, { name = "CLAMD_UPSTREAM_HOST", value = "127.0.0.1" }, { name = "CLAMD_UPSTREAM_PORT", value = "3310" }]
            volumeMounts = [{ volumeName = "guard", mountPath = "/etc/clamd-guard" }]
          },
        ]
      }
    }
  }
  depends_on = [azapi_resource.dns_link]
}

# --- the sandbox: four replicas, one job each ---------------------------------------------------------------------------------------------------------------------------------------------
resource "azapi_resource" "sandbox" {
  type      = local.container_apps
  name      = "doc-sandbox"
  parent_id = var.resource_group_id
  location  = var.location
  identity {
    type         = "UserAssigned"
    identity_ids = [var.pull.identity_id]
  }
  body = {
    properties = {
      environmentId       = var.environment_id
      workloadProfileName = "Consumption"
      configuration = merge(local.pull_only, {
        activeRevisionsMode = "Single"
        ingress             = { external = true, transport = "tcp", targetPort = 8080, exposedPort = 8080 }
        # a public key, mounted because the process reads a file
        secrets = [{ name = "job-public-jwk", value = var.job_public_jwk }]
      })
      template = {
        terminationGracePeriodSeconds = 30
        scale                         = { minReplicas = 4, maxReplicas = 4 }
        volumes = [
          { name = "jwk", storageType = "Secret", secrets = [{ secretRef = "job-public-jwk", path = "job_public_jwk" }] },
          { name = "jobs", storageType = "EmptyDir" },
        ]
        containers = [{
          name      = "doc-sandbox"
          image     = var.images.sandbox
          resources = { cpu = 0.5, memory = "1Gi" }
          env = [
            { name = "PORT", value = "8080" },
            { name = "JOB_PUBLIC_JWK_FILE", value = "/run/prometheus/secrets/job_public_jwk" },
            { name = "BLOB_HOSTS", value = "${var.vault_blob_host}:443" },
            { name = "JOB_DEADLINE_MS", value = "120000" },
            { name = "CLAMD_HOST", value = "clamd-guard" },
            { name = "CLAMD_PORT", value = "3310" },
            { name = "JOBS_DIR", value = "/jobs" },
            { name = "RECYCLE_AFTER_JOBS", value = "25" },
          ]
          volumeMounts = [{ volumeName = "jwk", mountPath = "/run/prometheus/secrets" }, { volumeName = "jobs", mountPath = "/jobs" }]
          probes       = [{ type = "Readiness", httpGet = { path = "/healthz", port = 8080, scheme = "HTTP" } }]
        }]
      }
    }
  }
  depends_on = [azapi_resource.dns_link]
}
