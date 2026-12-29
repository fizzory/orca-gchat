output "setup_profile_json" {
  description = "Credential-free Setup Profile JSON ready to import into Orca's Google Chat panel."
  value = jsonencode({
    kind           = "orca-gchat-setup-profile"
    schemaVersion  = 1
    appDisplayName = "@${var.app_display_name}"
    projectId      = var.project_id
    projectNumber  = var.project_number
    topic          = google_pubsub_topic.events.id
    subscription   = google_pubsub_subscription.pull.id
    runtimeSaEmail = google_service_account.runtime.email
    authMode       = var.keyless_operator_email != "" ? "keyless" : "sa-key"
    markupSyntax   = "MARKUP_SYNTAX_MARKDOWN"
  })
}

output "topic" {
  value = google_pubsub_topic.events.id
}

output "subscription" {
  value = google_pubsub_subscription.pull.id
}

output "runtime_sa_email" {
  value = google_service_account.runtime.email
}
