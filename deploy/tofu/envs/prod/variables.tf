# Everything a deployment decides. No secret is an input but the database's admin password, which is ephemeral: it is written once and never stored in the plan or the state.

variable "subscription_id" { type = string }
variable "resource_group_name" {
  type    = string
  default = "rg-prometheus-prod"
}
variable "location" {
  description = "EU only (data residency)."
  type        = string
  default     = "germanywestcentral"
  validation {
    condition     = contains(["germanywestcentral", "westeurope", "northeurope", "francecentral", "swedencentral", "polandcentral", "italynorth", "spaincentral", "austriaeast"], var.location)
    error_message = "The deployment stays in an EU region."
  }
}
variable "name_prefix" {
  description = "Prefix of the names that are unique in all of Azure (registry, key vaults, storage accounts)."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,11}$", var.name_prefix))
    error_message = "3 to 12 lower-case letters and digits, a letter first."
  }
}

# --- the mode facts that vary; the others are fixed in main.tf ---
variable "public_base_domain" { type = string }

# --- images: the same variables, with the same digests, as deploy/selfhost/compose.yaml; the names point at the registry of this deployment ---
variable "PROMETHEUS_CORE_IMAGE" {
  description = "The core image self-hosted runs."
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.PROMETHEUS_CORE_IMAGE))
    error_message = "An image is pinned by digest: name@sha256:..."
  }
}
variable "PROMETHEUS_OPS_API_IMAGE" {
  description = "The ops-api image self-hosted runs."
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.PROMETHEUS_OPS_API_IMAGE))
    error_message = "An image is pinned by digest: name@sha256:..."
  }
}
variable "PROMETHEUS_WEB_SSR_IMAGE" {
  description = "The web-ssr image self-hosted runs."
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.PROMETHEUS_WEB_SSR_IMAGE))
    error_message = "An image is pinned by digest: name@sha256:..."
  }
}
variable "PROMETHEUS_EDGE_IMAGE" {
  description = "The edge image self-hosted runs."
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.PROMETHEUS_EDGE_IMAGE))
    error_message = "An image is pinned by digest: name@sha256:..."
  }
}
variable "PROMETHEUS_MIGRATE_IMAGE" {
  description = "The migrate image self-hosted runs."
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.PROMETHEUS_MIGRATE_IMAGE))
    error_message = "An image is pinned by digest: name@sha256:..."
  }
}
variable "PROMETHEUS_WIKI_CURATOR_IMAGE" {
  description = "The wiki-curator image self-hosted runs."
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.PROMETHEUS_WIKI_CURATOR_IMAGE))
    error_message = "An image is pinned by digest: name@sha256:..."
  }
}
variable "PROMETHEUS_DOC_SANDBOX_IMAGE" {
  description = "The doc-sandbox image self-hosted runs."
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.PROMETHEUS_DOC_SANDBOX_IMAGE))
    error_message = "An image is pinned by digest: name@sha256:..."
  }
}
variable "CLAMAV_IMAGE" {
  description = "The clamav image of deploy/selfhost/compose.yaml, copied to the registry; a new digest every month carries the signatures."
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.CLAMAV_IMAGE))
    error_message = "An image is pinned by digest: name@sha256:..."
  }
}
variable "CLAMD_GUARD_IMAGE" {
  description = "The node base image that runs clamd-guard."
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.CLAMD_GUARD_IMAGE))
    error_message = "An image is pinned by digest: name@sha256:..."
  }
}

# --- what the operator chose; names and meanings as in deploy/selfhost/compose.yaml. They cannot override a fact or an address of this configuration. ---
variable "vendor_toggles" {
  description = "x-vendor-toggles: PAYMENTS, TURNSTILE, VOICE, ..., and the imprint."
  type        = map(string)
}
variable "public_values" {
  description = "x-public-values: site keys and client ids the browser sees."
  type        = map(string)
}
variable "ai_settings" {
  description = "x-ai-settings: AI_MODE, OPENAI_BASE_URL, the hosts that may see personal data, ..."
  type        = map(string)
}
variable "core_settings" {
  description = "The rest of the core's environment: mail, prices, VAT registrations, ..."
  type        = map(string)
}

# --- public halves of keys the operator holds ---
variable "stack_ca_pem" {
  description = "Certificate of the CA that signs the listeners. Their names: core.<internal zone>, ops-api.<internal zone>, web-ssr."
  type        = string
}
variable "sandbox_job_public_jwk" { type = string }

variable "pg_admin_password" {
  type      = string
  sensitive = true
  ephemeral = true
}
variable "pg_admin_password_version" {
  description = "Raise it to write the password again."
  type        = number
  default     = 1
}

variable "cloudflare_zone_id" { type = string }
variable "alert_email" { type = string }
variable "monthly_budget" {
  description = "In the currency of the subscription."
  type        = number
}
variable "budget_start" {
  description = "First day of a month, RFC 3339."
  type        = string
}
