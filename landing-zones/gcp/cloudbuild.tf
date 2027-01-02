# ============================================================================================
# Cloud Build Service Accounts — Agent Factory GCP Landing Zone (DESIGN_AUTHORITY §6.8 L3/L4, §6.14 SK1)
# Equivalent to landing-zones/aws/codebuild.tf.
#
# Stages (L3, SK1). Every step of a Cloud Build shares its service account, so each stage is a build of its own, as one of:
# - source   (`factory-prod-cb-source`, `factory-prod-skill-checker`): may read the source token; runs no submitted code
# - sandbox  (`factory-prod-cb-sandbox`): runs submitted code; may write its own log and nothing else
# - publish  (`factory-prod-cb`): may push the agent image; runs no submitted code
# `buildAgentImage` (packages/property-manager/src/gcp/cloudbuild.ts) and `cloudBuildSkillChecker`
# (packages/control-plane/src/gcp/skill-checker.ts) start them, and derive the account names from FACTORY_BUILDER_SA.
# ============================================================================================

data "google_project" "current" {
  project_id = var.project_id
}

# ---- 1. Publish stage (L3/L4) ---------------------------------------------------------------
resource "google_service_account" "cloudbuild" {
  account_id   = "${local.name}-cb"
  display_name = "Factory Cloud Build (publishes admitted agent images)"
}

resource "google_artifact_registry_repository_iam_member" "cb_writer" {
  location   = google_artifact_registry_repository.dynamic_agents.location
  repository = google_artifact_registry_repository.dynamic_agents.name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.cloudbuild.email}"
}

resource "google_artifact_registry_repository_iam_member" "cb_platform_reader" {
  location   = google_artifact_registry_repository.platform.location
  repository = google_artifact_registry_repository.platform.name
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${google_service_account.cloudbuild.email}"
}

resource "google_project_iam_member" "cb_log_writer" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.cloudbuild.email}"
}

resource "google_service_account_iam_member" "cb_sa_user" {
  service_account_id = google_service_account.cloudbuild.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:service-${data.google_project.current.number}@gcp-sa-cloudbuild.iam.gserviceaccount.com"
}

resource "google_storage_bucket_iam_member" "cb_handoff_reader" {
  bucket = google_storage_bucket.build_handoff.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.cloudbuild.email}"
}

# ---- 2. Source stage for agents -------------------------------------------------------------
resource "google_service_account" "cb_source" {
  account_id   = "${local.name}-cb-source"
  display_name = "Factory Cloud Build (fetches agent source, runs none of it)"
}

resource "google_project_iam_member" "cb_source_log_writer" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.cb_source.email}"
}

resource "google_secret_manager_secret_iam_member" "cb_source_token" {
  count     = var.agent_source_token_secret_name != "" ? 1 : 0
  secret_id = var.agent_source_token_secret_name
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.cb_source.email}"
}

# May add objects, never read or replace one.
resource "google_storage_bucket_iam_member" "cb_source_handoff" {
  for_each = { agents = google_service_account.cb_source.email, skills = google_service_account.skill_checker.email }
  bucket   = google_storage_bucket.build_handoff.name
  role     = "roles/storage.objectCreator"
  member   = "serviceAccount:${each.value}"
}

resource "google_service_account_iam_member" "cb_source_sa_user" {
  service_account_id = google_service_account.cb_source.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:service-${data.google_project.current.number}@gcp-sa-cloudbuild.iam.gserviceaccount.com"
}

# ---- 3. Sandbox stage: the only account submitted code runs beside --------------------------
# Its one permission is writing its log. Grant it nothing else (packages/conformance/src/builds-stages.test.ts).
resource "google_service_account" "cb_sandbox" {
  account_id   = "${local.name}-cb-sandbox"
  display_name = "Factory Cloud Build (runs submitted code, holds nothing)"
}

resource "google_project_iam_member" "cb_sandbox_log_writer" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.cb_sandbox.email}"
}

resource "google_service_account_iam_member" "cb_sandbox_sa_user" {
  service_account_id = google_service_account.cb_sandbox.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:service-${data.google_project.current.number}@gcp-sa-cloudbuild.iam.gserviceaccount.com"
}

# ---- 4. Hand-off bucket ---------------------------------------------------------------------
# The stages pass files through it. The sandbox has no access: the control plane gives each sandbox build a link to read its
# own source, and one that can store its image once.
resource "google_storage_bucket" "build_handoff" {
  name                        = "${local.name}-build-handoff-${var.project_id}" # the control plane derives the same name
  location                    = var.region
  force_destroy               = true
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  lifecycle_rule {
    condition {
      age = 1
    }
    action {
      type = "Delete"
    }
  }

  labels = {
    component   = "build-handoff"
    environment = var.environment
  }
}

resource "google_storage_bucket_iam_member" "cp_build_handoff" {
  for_each = toset(["roles/storage.objectViewer", "roles/storage.objectCreator"])
  bucket   = google_storage_bucket.build_handoff.name
  role     = each.key
  member   = "serviceAccount:${google_service_account.control_plane.email}"
}

# The control plane signs those links as itself.
resource "google_service_account_iam_member" "cp_signs_links" {
  service_account_id = google_service_account.control_plane.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_service_account.control_plane.email}"
}

# ---- 5. Source stage for skills (SK1) -------------------------------------------------------
# Holds NO Artifact Registry access. It fetches a skill and checks its code without running it.
resource "google_service_account" "skill_checker" {
  account_id   = "${local.name}-skill-checker"
  display_name = "Factory Cloud Build Skill Checker (SK1)"
}

resource "google_project_iam_member" "skill_checker_log_writer" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.skill_checker.email}"
}

resource "google_secret_manager_secret_iam_member" "skill_checker_source_token" {
  count     = var.agent_source_token_secret_name != "" ? 1 : 0
  secret_id = var.agent_source_token_secret_name
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.skill_checker.email}"
}

resource "google_service_account_iam_member" "skill_checker_sa_user" {
  service_account_id = google_service_account.skill_checker.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:service-${data.google_project.current.number}@gcp-sa-cloudbuild.iam.gserviceaccount.com"
}
