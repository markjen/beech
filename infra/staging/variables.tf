# Variables for the beech staging infrastructure.
# Defaults follow docs/STAGING.md: project beech-staging, region us-central1.

variable "project_id" {
  description = "GCP project id. The project must already exist (created with gcloud projects create) and have a billing account linked before apply."
  type        = string
  default     = "beech-staging"
}

variable "region" {
  description = "GCP region. us-central1 supports Cloud Run domain mappings."
  type        = string
  default     = "us-central1"
}

variable "github_repo" {
  description = "GitHub repository allowed to deploy via Workload Identity Federation, as owner/repo. The WIF attribute condition is scoped to exactly this repo."
  type        = string
  default     = "markjen/beech"
}

variable "db_tier" {
  description = "Cloud SQL machine tier. db-f1-micro is the smallest shared-core instance (~$10/month); resize later without code changes."
  type        = string
  default     = "db-f1-micro"
}

variable "db_disk_size_gb" {
  description = "Cloud SQL storage size in GB (auto-increase is on)."
  type        = number
  default     = 10
}

variable "db_deletion_protection" {
  description = "Set to false before `terraform destroy` can delete the Cloud SQL instance. Keep true in normal use."
  type        = bool
  default     = true
}

variable "custom_domain" {
  description = "Optional custom domain for the staging Cloud Run service, e.g. staging.beech.games. Empty (the default) skips the domain mapping — set it only after the first successful deploy, then add the DNS records the mapping prints and add the origin to the web OAuth client (see docs/STAGING.md)."
  type        = string
  default     = ""
}

variable "admin_custom_domain" {
  description = "Optional custom domain for the staging admin console, e.g. admin-staging.beech.games. Empty (the default) skips the domain mapping — set it only after a deploy has created the beech-admin-staging service, then add the DNS records the mapping prints."
  type        = string
  default     = ""
}
