output "setup_profile_json" {
  description = "Credential-free Setup Profile JSON ready to import into Orca's Google Chat panel after configuring the Google Chat app."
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

output "chat_app_console_checklist" {
  description = "Exact values required to configure the Google Chat app in Google Cloud Console (or via scripts/provision-gchat.sh) before pairing in Orca."
  value = {
    console_url               = "https://console.developers.google.com/apis/api/chat.googleapis.com/hangouts-chat?project=${var.project_id}"
    app_display_name          = var.app_display_name
    pubsub_topic              = google_pubsub_topic.events.id
    addon_publisher           = "serviceAccount:${google_project_service_identity.gsuiteaddons.email}"
    classic_publisher         = "serviceAccount:chat-api-push@system.gserviceaccount.com"
    classic_publisher_granted = var.enable_classic_chat_publisher
    runtime_sa_email          = google_service_account.runtime.email
    next_step                 = "Terraform does not configure the Google Chat app. Configure the Chat app in Google Cloud Console (or run scripts/provision-gchat.sh) with pubsub_topic before importing setup_profile_json and pairing in Orca."
  }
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
