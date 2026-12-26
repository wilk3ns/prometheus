# Exact pins: `.terraform.lock.hcl` beside this file carries their checksums, and `check/Dockerfile` bakes exactly these builds into the offline check image.
terraform {
  required_version = "~> 1.12.0"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "5.16.0"
    }
    azapi = {
      source  = "azure/azapi"
      version = "2.14.0"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "5.30.0"
    }
  }
}
