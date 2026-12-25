# The state holds one credential (the cache's access key): it lives in a blob account an operator reaches with an Entra login, never with an account key. The account is made by hand, once, and named at
# `init` (`-backend-config=resource_group_name=... -backend-config=storage_account_name=... -backend-config=container_name=...`).
terraform {
  backend "azurerm" {
    key              = "prod.tfstate"
    use_azuread_auth = true
  }
}
