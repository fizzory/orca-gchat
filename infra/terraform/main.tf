# Infrastructure-only Terraform for Orca Google Chat Bot Connector.
# Intentionally contains NO google_service_account_key resources so private keys never enter Terraform state.
# Note: Terraform provisions GCP infrastructure only; configure the Google Chat app itself via
# scripts/provision-gchat.sh or Google Cloud Console (using output.chat_app_console_checklist) before pairing.

terraform {
  required_version = ">= 1.5.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 5.0"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = ">= 5.0"
    }
  }
}

locals {
  required_apis = toset([
    "chat.googleapis.com",
    "pubsub.googleapis.com",
    "gsuiteaddons.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
  ])
  keyless_operator_member = var.keyless_operator_email == "" ? "" : (
    endswith(var.keyless_operator_email, ".gserviceaccount.com")
    ? "serviceAccount:${var.keyless_operator_email}"
    : "user:${var.keyless_operator_email}"
  )
}

resource "google_project_service" "apis" {
  for_each           = local.required_apis
  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

resource "google_project_service_identity" "gsuiteaddons" {
  provider   = google-beta
  project    = var.project_id
  service    = "gsuiteaddons.googleapis.com"
  depends_on = [google_project_service.apis]
}

resource "google_service_account" "runtime" {
  project      = var.project_id
  account_id   = var.runtime_sa_name
  display_name = "Orca Google Chat Bot"
  depends_on   = [google_project_service.apis]
}

resource "google_pubsub_topic" "events" {
  project    = var.project_id
  name       = var.topic_id
  depends_on = [google_project_service.apis]
}

resource "google_pubsub_topic_iam_member" "addon_publisher" {
  project = var.project_id
  topic   = google_pubsub_topic.events.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:${google_project_service_identity.gsuiteaddons.email}"
}

resource "google_pubsub_topic_iam_member" "classic_chat_publisher" {
  count   = var.enable_classic_chat_publisher ? 1 : 0
  project = var.project_id
  topic   = google_pubsub_topic.events.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:chat-api-push@system.gserviceaccount.com"
}

resource "google_pubsub_subscription" "pull" {
  project              = var.project_id
  name                 = var.subscription_id
  topic                = google_pubsub_topic.events.name
  ack_deadline_seconds = 60

  expiration_policy {
    ttl = ""
  }
}

resource "google_pubsub_subscription_iam_member" "runtime_subscriber" {
  project      = var.project_id
  subscription = google_pubsub_subscription.pull.name
  role         = "roles/pubsub.subscriber"
  member       = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_service_account_iam_member" "keyless_token_creator" {
  count              = var.keyless_operator_email != "" ? 1 : 0
  service_account_id = google_service_account.runtime.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = local.keyless_operator_member
}

resource "google_project_iam_member" "keyless_service_usage_consumer" {
  count   = var.keyless_operator_email != "" ? 1 : 0
  project = var.project_id
  role    = "roles/serviceusage.serviceUsageConsumer"
  member  = local.keyless_operator_member
}
