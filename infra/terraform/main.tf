# Infrastructure-only Terraform for Orca Google Chat Bot Connector.
# Intentionally contains NO google_service_account_key resources so private keys never enter Terraform state.

terraform {
  required_version = ">= 1.5.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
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
  addon_publisher_sa = "service-${var.project_number}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com"
}

resource "google_project_service" "apis" {
  for_each           = local.required_apis
  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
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
  member  = "serviceAccount:${local.addon_publisher_sa}"
}

resource "google_pubsub_subscription" "pull" {
  project              = var.project_id
  name                 = var.subscription_id
  topic                = google_pubsub_topic.events.name
  ack_deadline_seconds = 60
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
  member             = "user:${var.keyless_operator_email}"
}
