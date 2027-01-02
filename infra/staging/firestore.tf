# Firestore Stage 1 feasibility database (plan docs/FIRESTORE_MIGRATION.md
# §12 Stage 1, issue #330). Disposable, synthetic data only: the exemplar
# proof (server/scripts/firestore-stage1-proof.mjs) runs against it.
# Staging only — nothing here references beech-prod, and production has
# no Firestore database until the Stage 5 cutover decision.
#
# Created 2027-01-01 via gcloud (no terraform binary on the agent VM):
#   gcloud services enable firestore.googleapis.com --project=beech-staging
#   gcloud firestore databases create --project=beech-staging \
#     --database=fs-stage1-20270101 --location=us-central1 \
#     --type=firestore-native --edition=standard
# Import into state before the next apply so Terraform adopts it instead
# of trying to recreate it:
#   terraform import google_firestore_database.fs_stage1 \
#     projects/beech-staging/databases/fs-stage1-20270101
# Edition is immutable per database: STANDARD here matches the plan's
# Standard-edition design; a future production database is a separate
# decision (plan §14-D3).

resource "google_firestore_database" "fs_stage1" {
  project     = var.project_id
  name        = "fs-stage1-20270101"
  location_id = var.region
  type        = "FIRESTORE_NATIVE"

  # PITR pinned to the live database (verified 2027-01-02 via
  # `gcloud firestore databases describe`):
  # pointInTimeRecoveryEnablement POINT_IN_TIME_RECOVERY_DISABLED.
  # Declared explicitly so the import plan is clean instead of
  # proposing a PITR change.
  # Edition is NOT declared: the live database is STANDARD (immutable,
  # set at creation), but google provider ~> 5.0 (5.45.2) has no
  # edition/database_edition argument on google_firestore_database, so
  # declaring it would fail terraform validate/plan/import. Declaring
  # edition requires a provider bump to a release with
  # `database_edition` — a separate decision.
  point_in_time_recovery_enablement = "POINT_IN_TIME_RECOVERY_DISABLED"

  # Server-library default for Standard; the Stage 1 contention proof
  # flips it to OPTIMISTIC and back via gcloud to measure both modes.
  concurrency_mode = "PESSIMISTIC"

  # Disposable proof database: deletable without a protection flip.
  delete_protection_state = "DELETE_PROTECTION_DISABLED"

  depends_on = [google_project_service.apis]
}

# Composite indexes the Stage 1 proof exercises (plan Appendix C shapes).
# Created via gcloud during the proof to time index build; declared here
# so the staging shape is reproducible. Import before next apply
# (ids verified READY 2027-01-02):
#   terraform import 'google_firestore_index.trade_ins_user_created' \
#     'projects/beech-staging/databases/fs-stage1-20270101/collectionGroups/tradeIns/indexes/CICAgOjXh4EK'
#   terraform import 'google_firestore_index.creator_royalties_creator_created' \
#     'projects/beech-staging/databases/fs-stage1-20270101/collectionGroups/creatorRoyalties/indexes/CICAgJiUpoMK'
resource "google_firestore_index" "trade_ins_user_created" {
  project    = var.project_id
  database   = google_firestore_database.fs_stage1.name
  collection = "tradeIns"

  fields {
    field_path = "userId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "createdAt"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "creator_royalties_creator_created" {
  project    = var.project_id
  database   = google_firestore_database.fs_stage1.name
  collection = "creatorRoyalties"

  fields {
    field_path = "creatorUserId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "createdAt"
    order      = "DESCENDING"
  }
}

# Lets the staging runtime identity use Firestore if/when a staging
# revision runs with DATA_BACKEND=firestore (exemplars only today).
resource "google_project_iam_member" "beech_run_datastore_user" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.beech_run.email}"
}
