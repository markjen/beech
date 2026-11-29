# beech — staging infrastructure (Terraform)
#
# Mirrors the production root in infra/ (docs/GCP.md, infra/README.md)
# but for the beech-staging project, with its own state bucket, database,
# secrets and service accounts. Nothing here touches beech-prod.
#
# Bootstrap order (billing first, then the state bucket, then apply):
#   gcloud projects create beech-staging --name="beech staging"
#   gcloud beta billing projects link beech-staging \
#     --billing-account=<"My Billing Account">
#   gsutil mb -p beech-staging -l us-central1 gs://beech-staging-tfstate
#   gsutil versioning set on gs://beech-staging-tfstate
#   cd infra/staging && terraform init && terraform plan && terraform apply
#
# What this creates:
#   - required APIs (Cloud Run, Cloud SQL Admin, Artifact Registry,
#     Secret Manager, IAM Credentials, STS, Cloud Build)
#   - Artifact Registry docker repo "beech"
#   - Cloud SQL PostgreSQL 16 instance "beech-db" + database "beech" +
#     user "beech" with a generated password stored in Secret Manager
#   - staging-only secrets beech-gift-code-pepper and beech-admin-token
#     (new random values — never the production values)
#   - runtime service account "beech-run" (Cloud SQL client + secret accessor)
#   - deployer service account "beech-deploy" (Cloud Run admin, Artifact
#     Registry writer, service-account user) federated to GitHub Actions
#     via Workload Identity Federation — no keys anywhere
#
# What this does NOT create (same as production):
#   - the Cloud Run services themselves. `.github/workflows/deploy-staging.yml`
#     creates/updates the "beech-staging" and "beech-admin-staging" services
#     on every deploy. Terraform only provides everything the deploy needs
#     to exist first.
#   - the Terraform state bucket (see above — bootstrap it first).
#   - the Google OAuth client for sign-in (Console, see docs/STAGING.md).
#   - Firebase/FCM, Cloud Scheduler ticks, monitoring/uptime checks:
#     deliberately off in staging v1 (see docs/STAGING.md).

terraform {
  required_version = ">= 1.5.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.0"
    }
  }

  # Remote state. The bucket must exist BEFORE `terraform init` — it is
  # deliberately not managed by this configuration (chicken-and-egg).
  #   gsutil mb -p beech-staging -l us-central1 gs://beech-staging-tfstate
  #   gsutil versioning set on gs://beech-staging-tfstate
  # The bucket is private to the project; the state contains the database
  # password (marked sensitive), so it must never be committed to git.
  backend "gcs" {
    bucket = "beech-staging-tfstate"
    prefix = "terraform/state"
  }
}
