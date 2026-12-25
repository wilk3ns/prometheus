# Two platform alarms: a process that refuses to start or to go on (the curator's egress proof among them), and the monthly budget. Product alarms (cost breakers, the age of pending wiki work) are the core's.
variable "resource_group_name" { type = string }
variable "resource_group_id" { type = string }
variable "location" { type = string }
variable "alert_email" { type = string }
variable "log_analytics_workspace_id" { type = string }
variable "monthly_budget" { type = number }
variable "budget_start" { type = string }

resource "azurerm_monitor_action_group" "operators" {
  name                = "ag-operators"
  resource_group_name = var.resource_group_name
  short_name          = "operators"
  email_receiver {
    name          = "operator"
    email_address = var.alert_email
  }
}

resource "azurerm_monitor_scheduled_query_rules_alert_v2" "boot_refused" {
  name                 = "process-refused"
  resource_group_name  = var.resource_group_name
  location             = var.location
  scopes               = [var.log_analytics_workspace_id]
  severity             = 1
  evaluation_frequency = "PT5M"
  window_duration      = "PT5M"
  # the table appears with the first log line, after the first apply
  skip_query_validation = true
  criteria {
    query                   = <<-KQL
      ContainerAppConsoleLogs_CL
      | where Log_s has "BOOT_REFUSED" or Log_s has "EGRESS_RULES_MISSING"
    KQL
    operator                = "GreaterThan"
    threshold               = 0
    time_aggregation_method = "Count"
  }
  action {
    action_groups = [azurerm_monitor_action_group.operators.id]
  }
}

resource "azurerm_consumption_budget_resource_group" "monthly" {
  name              = "monthly"
  resource_group_id = var.resource_group_id
  amount            = var.monthly_budget
  time_grain        = "Monthly"
  time_period {
    start_date = var.budget_start
  }
  dynamic "notification" {
    for_each = toset([80, 100])
    content {
      operator       = "GreaterThanOrEqualTo"
      threshold      = notification.value
      contact_emails = [var.alert_email]
    }
  }
}
