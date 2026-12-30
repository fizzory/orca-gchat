variable "project_id" {
  description = "Dedicated Google Cloud project ID for the Orca Google Chat app."
  type        = string
}

variable "project_number" {
  description = "Numeric Google Cloud project number."
  type        = string
}

variable "app_display_name" {
  description = "Display name of the Google Chat app (3-25 characters)."
  type        = string
  default     = "Orca Helper"
}

variable "topic_id" {
  description = "Pub/Sub topic ID receiving Google Chat events."
  type        = string
  default     = "orca-gchat-events"
}

variable "subscription_id" {
  description = "Pub/Sub pull subscription ID consumed by the single Orca host."
  type        = string
  default     = "orca-gchat-sub"
}

variable "runtime_sa_name" {
  description = "Service account ID used by the Orca connector at runtime."
  type        = string
  default     = "orca-gchat-bot"
}

variable "keyless_operator_email" {
  description = "Optional Google operator email (user or *.gserviceaccount.com service account) granted roles/iam.serviceAccountTokenCreator on the runtime SA and roles/serviceusage.serviceUsageConsumer on the project for keyless mode."
  type        = string
  default     = ""
}

variable "enable_classic_chat_publisher" {
  description = "When true, also grants roles/pubsub.publisher on the events topic to chat-api-push@system.gserviceaccount.com for classic (non-Workspace Add-on) Google Chat apps."
  type        = bool
  default     = false
}
