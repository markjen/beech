# beech staging infrastructure on Google Cloud.
# Mirrors infra/main.tf (production) for the beech-staging project:
# same shape, staging names, its own database, secrets and identities.
# No resource here references beech-prod in any way.

data "google_project" "current" {
  project_id = var.project_id
}

# ---------------------------------------------------------------- APIs

resource "google_project_service" "apis" {
  for_each = toset([
    "run.googleapis.com",
    "sqladmin.googleapis.com",
    "artifactregistry.googleapis.com",
    "secretmanager.googleapis.com",
    "iamcredentials.googleapis.com",
    "sts.googleapis.com",
    # Cloud Build: only used for a manual first deploy from a machine
    # without Docker (gcloud builds submit); the GitHub workflow builds
    # on the runner and never uses it.
    "cloudbuild.googleapis.com",
    # Firestore Stage 1 feasibility database (firestore.tf, #330).
    "firestore.googleapis.com",
    # Deliberately NOT enabled in staging v1: firebase/fcm (push),
    # cloudscheduler (push/merch ticks) — see docs/STAGING.md.
  ])

  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

# ------------------------------------------------------- container images

resource "google_artifact_registry_repository" "beech" {
  project       = var.project_id
  location      = var.region
  repository_id = "beech"
  description   = "beech staging container images"
  format        = "DOCKER"

  depends_on = [google_project_service.apis]
}

# ---------------------------------------------------------------- database

resource "google_sql_database_instance" "beech_db" {
  project          = var.project_id
  name             = "beech-db"
  database_version = "POSTGRES_16"
  region           = var.region

  settings {
    tier              = var.db_tier
    edition           = "ENTERPRISE"
    disk_size         = var.db_disk_size_gb
    disk_autoresize   = true
    availability_type = "ZONAL"

    # Daily automated backups at 03:00 UTC, seven kept. No point-in-time
    # recovery in staging: a fresh staging database is cheap to rebuild
    # from a redeploy (migrations run at startup).
    backup_configuration {
      enabled    = true
      start_time = "03:00"

      backup_retention_settings {
        retained_backups = 7
        retention_unit   = "COUNT"
      }
    }
  }

  # Flip var.db_deletion_protection to false before a destroy.
  deletion_protection = var.db_deletion_protection

  depends_on = [google_project_service.apis]
}

resource "google_sql_database" "beech" {
  project  = var.project_id
  name     = "beech"
  instance = google_sql_database_instance.beech_db.name
}

# Generated once and stored in Secret Manager. The value is marked
# sensitive; it lives in the Terraform state (private GCS bucket) and in
# Secret Manager — never in the repo, never in a GitHub variable.
resource "random_password" "db_password" {
  length           = 24
  special          = true
  override_special = "!#$%&*()-_=+[]{}<>:?"
}

resource "google_sql_user" "beech" {
  project  = var.project_id
  name     = "beech"
  instance = google_sql_database_instance.beech_db.name
  password = random_password.db_password.result
}

resource "google_secret_manager_secret" "db_password" {
  project   = var.project_id
  secret_id = "beech-db-password"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "db_password" {
  secret      = google_secret_manager_secret.db_password.id
  secret_data = random_password.db_password.result
}

# ------------------------------------------------- staging-only secrets
# The gift-code pepper and the admin CLI token. New random values,
# generated here — never the production values (rotating the pepper
# orphans unredeemed gift cards, and the admin token is the CLI's only
# credential, so staging must not share either with production).
# Unlike production, where these were created by hand (infra/README.md),
# staging manages them in Terraform so a fresh staging project is
# reproducible from this directory alone.

resource "random_password" "gift_code_pepper" {
  length  = 32
  special = false
}

resource "google_secret_manager_secret" "gift_code_pepper" {
  project   = var.project_id
  secret_id = "beech-gift-code-pepper"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "gift_code_pepper" {
  secret      = google_secret_manager_secret.gift_code_pepper.id
  secret_data = random_password.gift_code_pepper.result
}

resource "random_password" "admin_token" {
  length  = 32
  special = false
}

resource "google_secret_manager_secret" "admin_token" {
  project   = var.project_id
  secret_id = "beech-admin-token"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "admin_token" {
  secret      = google_secret_manager_secret.admin_token.id
  secret_data = random_password.admin_token.result
}

# ------------------------------------------------------- runtime identity

resource "google_service_account" "beech_run" {
  project      = var.project_id
  account_id   = "beech-run"
  display_name = "beech staging Cloud Run runtime"
  description  = "Identity the staging Cloud Run services run as. Connects to Cloud SQL and reads the database password and staging secrets from Secret Manager."
}

# Lets the runtime service reach Cloud SQL (via the --add-cloudsql-instances
# unix socket) and read the staging secrets.
resource "google_project_iam_member" "beech_run_cloudsql_client" {
  project = var.project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:${google_service_account.beech_run.email}"
}

resource "google_secret_manager_secret_iam_member" "beech_run_secret_accessor" {
  for_each = toset([
    google_secret_manager_secret.db_password.secret_id,
    google_secret_manager_secret.gift_code_pepper.secret_id,
    google_secret_manager_secret.admin_token.secret_id,
  ])

  project   = var.project_id
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.beech_run.email}"
}

# ------------------------------------------------------ deployer identity

resource "google_service_account" "beech_deploy" {
  project      = var.project_id
  account_id   = "beech-deploy"
  display_name = "beech staging GitHub Actions deployer"
  description  = "Identity GitHub Actions assumes via Workload Identity Federation to build, push and deploy staging. No key file exists for it."
}

# run.admin: create/update the Cloud Run services.
# artifactregistry.writer: push images.
# iam.serviceAccountUser: deploy the services as beech-run.
resource "google_project_iam_member" "beech_deploy_roles" {
  for_each = toset([
    "roles/run.admin",
    "roles/artifactregistry.writer",
    "roles/iam.serviceAccountUser",
  ])

  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.beech_deploy.email}"
}

# ------------------------------------------- Workload Identity Federation
# GitHub Actions authenticates as beech-deploy with a short-lived OIDC
# token — no service-account key is ever created or stored in GitHub.

resource "google_iam_workload_identity_pool" "github" {
  project                   = var.project_id
  workload_identity_pool_id = "github"
  display_name              = "GitHub Actions"
  description               = "Federates GitHub Actions OIDC tokens so the beech repo can deploy staging without keys."
}

resource "google_iam_workload_identity_pool_provider" "github" {
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "GitHub"
  description                        = "OIDC provider for token.actions.githubusercontent.com"

  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
  }

  # Only this repo may assume the deployer service account.
  attribute_condition = "assertion.repository == \"${var.github_repo}\""

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account_iam_member" "beech_deploy_workload_identity_user" {
  service_account_id = google_service_account.beech_deploy.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/projects/${data.google_project.current.number}/locations/global/workloadIdentityPools/github/attribute.repository/${var.github_repo}"
}

# ------------------------------------------------------------ custom domain
# Optional, off by default (var.custom_domain = ""). Only enable after the
# first successful deploy has created the Cloud Run service, and add the DNS
# records the mapping prints plus the origin to the web OAuth client
# (see docs/STAGING.md). The preferred domain is staging.beech.games.

resource "google_cloud_run_domain_mapping" "beech_staging" {
  count    = var.custom_domain != "" ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = var.custom_domain

  metadata {
    namespace = var.project_id
  }

  spec {
    route_name = "beech-staging"
  }
}

# Admin console domain. Only create this AFTER a deploy has created the
# beech-admin-staging service — the mapping fails if the service does not
# exist yet. Set var.admin_custom_domain, apply, then add the DNS records
# the mapping prints (see docs/STAGING.md).
resource "google_cloud_run_domain_mapping" "admin_staging" {
  count    = var.admin_custom_domain != "" ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = var.admin_custom_domain

  metadata {
    namespace = var.project_id
  }

  spec {
    route_name = "beech-admin-staging"
  }
}
