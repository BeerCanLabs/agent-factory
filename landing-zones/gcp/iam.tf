# ============================================================================================
# IAM — Agent Factory GCP Landing Zone
# One Service Account per component; minimal IAM per the zero-trust pattern.
# Equivalent to landing-zones/aws/iam.tf.
# ============================================================================================

# ---- control plane ---------------------------------------------------------------------------
resource "google_service_account" "control_plane" {
  account_id   = "${local.name}-cp"
  display_name = "Factory Control Plane"
}

# Invoke Cloud Run Jobs (to wake agents)
resource "google_project_iam_member" "cp_run_invoker" {
  project = var.project_id
  role    = "roles/run.invoker"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

# Register and run Cloud Run Jobs (dynamic agent registration). This role cannot change who may call a service.
resource "google_project_iam_member" "cp_run_developer" {
  project = var.project_id
  role    = "roles/run.developer"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

# Trigger Cloud Build builds (dynamic agent admission builds & SK1 skill checks)
resource "google_project_iam_member" "cp_cloudbuild_editor" {
  project = var.project_id
  role    = "roles/cloudbuild.builds.editor"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

# Read run and build logs for the operator API (KPF F3).
resource "google_project_iam_member" "cp_log_viewer" {
  project = var.project_id
  role    = "roles/logging.viewer"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

# Agent identities live in a project that holds nothing else (S1). A service account administrator can let itself act as
# any account it administers, so the control plane holds that right only there, never in the factory project.
resource "google_project_iam_member" "cp_agent_identity_admin" {
  project = var.agent_identity_project_id
  role    = "roles/iam.serviceAccountAdmin"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_project_iam_member" "cp_agent_identity_user" {
  project = var.agent_identity_project_id
  role    = "roles/iam.serviceAccountUser"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

# Cloud Run starts a job as an account from another project only when its service agent may mint that account's tokens.
resource "google_project_iam_member" "run_agent_identity_tokens" {
  project = var.agent_identity_project_id
  role    = "roles/iam.serviceAccountTokenCreator"
  member  = "serviceAccount:service-${data.google_project.current.number}@serverless-robot-prod.iam.gserviceaccount.com"
}

# Secrets (S1, K5). Creating, writing, reading and granting access are separate rights. A name is the boundary: the
# egress may read *_API_KEY, *_API_TOKEN, *_GITHUB_TOKEN and *_DISCORD_BOT_TOKEN, so the control plane writes those and neither reads nor grants them.
# #939: it can neither write nor read the first-run setup code, and reads only its digest (cp_setup_digest_reader).
resource "google_project_iam_custom_role" "secret_create" {
  role_id     = replace("${local.name}_secret_create", "-", "_")
  title       = "Factory secret create and list"
  permissions = ["secretmanager.secrets.create", "secretmanager.secrets.list"]
}

resource "google_project_iam_custom_role" "secret_write" {
  role_id     = replace("${local.name}_secret_write", "-", "_")
  title       = "Factory secret write"
  permissions = ["secretmanager.secrets.get", "secretmanager.versions.add", "secretmanager.versions.get", "secretmanager.versions.list"]
}

resource "google_project_iam_custom_role" "secret_grant" {
  role_id     = replace("${local.name}_secret_grant", "-", "_")
  title       = "Factory agent secret access"
  permissions = ["secretmanager.secrets.getIamPolicy", "secretmanager.secrets.setIamPolicy"]
}

# Delete is separate from write, and it does not include versions.access, so the control plane still cannot read a provider key (S1).
resource "google_project_iam_custom_role" "secret_delete" {
  role_id     = replace("${local.name}_secret_delete", "-", "_")
  title       = "Factory provider key delete"
  permissions = ["secretmanager.secrets.delete"]
}

# Create and list are checked on the project, so a condition on a secret's name cannot apply to them.
resource "google_project_iam_member" "cp_secret_create" {
  project = var.project_id
  role    = google_project_iam_custom_role.secret_create.id
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_project_iam_member" "cp_secret_write" {
  project = var.project_id
  role    = google_project_iam_custom_role.secret_write.id
  member  = "serviceAccount:${google_service_account.control_plane.email}"
  condition {
    title       = "factory-secrets-not-the-setup-code"
    description = "Write factory secrets except the setup code and its digest (#939)"
    expression  = "resource.name.extract('/secrets/{name}').startsWith('${local.secrets_prefix}') && !resource.name.extract('/secrets/{name}').startsWith('${local.secrets_prefix}SETUP_CODE')"
  }
}

resource "google_project_iam_member" "cp_secret_read" {
  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
  condition {
    title       = "factory-secrets-not-provider-keys"
    description = "Read factory secrets except the keys the egress holds and the setup code (S1)"
    expression  = "resource.name.extract('/secrets/{name}/versions/').startsWith('${local.secrets_prefix}') && !(resource.name.extract('/secrets/{name}/versions/').endsWith('_API_KEY') || resource.name.extract('/secrets/{name}/versions/').endsWith('_API_TOKEN') || resource.name.extract('/secrets/{name}/versions/').endsWith('_GITHUB_TOKEN') || resource.name.extract('/secrets/{name}/versions/').endsWith('_DISCORD_BOT_TOKEN') || resource.name.extract('/secrets/{name}/versions/').startsWith('${local.secrets_prefix}SETUP_CODE'))"
  }
}

resource "google_project_iam_member" "cp_secret_grant" {
  project = var.project_id
  role    = google_project_iam_custom_role.secret_grant.id
  member  = "serviceAccount:${google_service_account.control_plane.email}"
  condition {
    title       = "agent-secrets-only"
    description = "Grant an agent its own secrets, never a platform secret or a key the egress holds (S1)"
    expression  = "resource.name.extract('/secrets/{name}').startsWith('${local.secrets_prefix}') && !(resource.name.endsWith('_API_KEY') || resource.name.endsWith('_API_TOKEN') || resource.name.endsWith('_GITHUB_TOKEN') || resource.name.endsWith('_DISCORD_BOT_TOKEN') || resource.name.extract('/secrets/{name}').startsWith('${local.secrets_prefix}FACTORY_') || resource.name.extract('/secrets/{name}').startsWith('${local.secrets_prefix}GATEKEEPER_') || resource.name.extract('/secrets/{name}').startsWith('${local.secrets_prefix}WEBHOOK_SIGNING_') || resource.name.extract('/secrets/{name}').startsWith('${local.secrets_prefix}SETUP_CODE'))"
  }
}

resource "google_project_iam_member" "cp_secret_delete" {
  project = var.project_id
  role    = google_project_iam_custom_role.secret_delete.id
  member  = "serviceAccount:${google_service_account.control_plane.email}"
  condition {
    title       = "provider-api-keys-only"
    description = "Delete a provider API key this factory stored, never a platform secret or another kind of key (S1)"
    expression  = "resource.name.extract('/secrets/{name}').startsWith('${local.secrets_prefix}') && resource.name.extract('/secrets/{name}').endsWith('_API_KEY')"
  }
}

resource "google_project_iam_member" "cp_setup_digest_reader" {
  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
  condition {
    title       = "setup-code-digest-only"
    description = "Read ${local.secrets_prefix}SETUP_CODE_DIGEST, never the setup code itself (#939)"
    expression  = "resource.name.extract('/secrets/{name}') == '${local.secrets_prefix}SETUP_CODE_DIGEST' || resource.name.extract('/secrets/{name}').startsWith('${local.secrets_prefix}SETUP_CODE_DIGEST/')"
  }
}

# Read agent images from Artifact Registry
resource "google_project_iam_member" "cp_ar_reader" {
  project = var.project_id
  role    = "roles/artifactregistry.reader"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

# Manage mind bucket IAM policy (so Property Manager can add prefix-scoped bindings for dynamic agent SAs)
resource "google_storage_bucket_iam_member" "cp_mind_admin" {
  bucket = google_storage_bucket.mind.name
  role   = "roles/storage.admin"
  member = "serviceAccount:${google_service_account.control_plane.email}"
}

# Ledger WORM bucket: append-only writes + reads for checkpointing and cold-boot hydration
resource "google_storage_bucket_iam_member" "cp_ledger_writer" {
  bucket = google_storage_bucket.ledger_worm.name
  role   = "roles/storage.objectCreator"
  member = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_storage_bucket_iam_member" "cp_ledger_reader" {
  bucket = google_storage_bucket.ledger_worm.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.control_plane.email}"
}

# Control-plane durable state bucket (R1: mounted at /data)
resource "google_storage_bucket_iam_member" "cp_state_admin" {
  bucket = google_storage_bucket.state.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.control_plane.email}"
}

# Versioned deployment configuration store bucket (SK3, R1)
resource "google_storage_bucket_iam_member" "cp_config_admin" {
  bucket = google_storage_bucket.config.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.control_plane.email}"
}

# Skill packages (A4, SK4) are one folder of the config bucket. The control plane writes them (cp_config_admin); builds and the
# skill checker may read that folder and nothing else in the bucket.
resource "google_storage_managed_folder" "skill_packages" {
  bucket        = google_storage_bucket.config.name
  name          = "skill-packages/"
  force_destroy = true # deletes the folder's access rules only through Terraform; the bucket itself is protected
}

resource "google_storage_managed_folder_iam_member" "cb_source_skill_packages_reader" {
  bucket         = google_storage_bucket.config.name
  managed_folder = google_storage_managed_folder.skill_packages.name
  role           = "roles/storage.objectViewer"
  member         = "serviceAccount:${google_service_account.cb_source.email}"
}

resource "google_storage_managed_folder_iam_member" "skill_checker_skill_packages_reader" {
  bucket         = google_storage_bucket.config.name
  managed_folder = google_storage_managed_folder.skill_packages.name
  role           = "roles/storage.objectViewer"
  member         = "serviceAccount:${google_service_account.skill_checker.email}"
}

# Publish Inspector events to Pub/Sub event bus
resource "google_pubsub_topic_iam_member" "cp_events_publisher" {
  topic  = google_pubsub_topic.events.name
  role   = "roles/pubsub.publisher"
  member = "serviceAccount:${google_service_account.control_plane.email}"
}

# The control plane acts as these accounts and no other in the factory project (S1). Accounts it creates for agents are
# in the agent identity project (cp_agent_identity_user).
resource "google_service_account_iam_member" "cp_acts_as_builder" {
  service_account_id = google_service_account.cloudbuild.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_service_account_iam_member" "cp_acts_as_cb_source" {
  service_account_id = google_service_account.cb_source.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_service_account_iam_member" "cp_acts_as_cb_sandbox" {
  service_account_id = google_service_account.cb_sandbox.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_service_account_iam_member" "cp_acts_as_skill_checker" {
  service_account_id = google_service_account.skill_checker.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_service_account_iam_member" "cp_acts_as_static_agent" {
  for_each           = var.agents
  service_account_id = google_service_account.agent[each.key].name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.control_plane.email}"
}

# ---- accountant (§6.15: dedicated read-only identity for billing and compute inventory) -------
resource "google_service_account" "accountant" {
  account_id   = "${local.name}-accountant"
  display_name = "Factory Accountant (read-only billing & compute inventory)"
}

resource "google_project_iam_member" "accountant_run_viewer" {
  project = var.project_id
  role    = "roles/run.viewer"
  member  = "serviceAccount:${google_service_account.accountant.email}"
}

resource "google_project_iam_member" "accountant_bq_job_user" {
  project = var.project_id
  role    = "roles/bigquery.jobUser"
  member  = "serviceAccount:${google_service_account.accountant.email}"
}

resource "google_bigquery_dataset_iam_member" "accountant_bq_data_viewer" {
  dataset_id = google_bigquery_dataset.billing_export.dataset_id
  role       = "roles/bigquery.dataViewer"
  member     = "serviceAccount:${google_service_account.accountant.email}"
}

# Control plane impersonates the Accountant SA for all billing and inventory reads
resource "google_service_account_iam_member" "cp_impersonate_accountant" {
  service_account_id = google_service_account.accountant.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_service_account.control_plane.email}"
}

# ---- console (A2: unprivileged UI proxy; holds zero secrets or cloud permissions) ------------
resource "google_service_account" "console" {
  account_id   = "${local.name}-console"
  display_name = "Factory Console (unprivileged operator UI)"
}

# Allow console to invoke control-plane internally
resource "google_project_iam_member" "console_run_invoker" {
  project = var.project_id
  role    = "roles/run.invoker"
  member  = "serviceAccount:${google_service_account.console.email}"
}

# ---- gatekeeper-egress -----------------------------------------------------------------------
resource "google_service_account" "gatekeeper_egress" {
  account_id   = "${local.name}-gw"
  display_name = "Factory gatekeeper-egress"
}

# Vertex AI invocation for the Executive inside gatekeeper-egress (M1-M3, E5)
resource "google_project_iam_member" "gw_vertex_ai_user" {
  project = var.project_id
  role    = "roles/aiplatform.user"
  member  = "serviceAccount:${google_service_account.gatekeeper_egress.email}"
}

# Provider API keys/tokens and per-agent GitHub tokens the egress injects. Excludes `---` (Keymaster grant paths such as
# connections/*, shared/*/subscription/*, users/*), signing keys, setup codes, and platform tokens (S1). A read is checked on
# the secret version, so the condition takes the name before /versions/.
resource "google_project_iam_member" "gw_provider_api_keys" {
  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = "serviceAccount:${google_service_account.gatekeeper_egress.email}"
  condition {
    title       = "platform-api-keys-only"
    description = "Egress may read prefixed secrets ending in _API_KEY, _API_TOKEN, or _GITHUB_TOKEN (no Keymaster grant paths)"
    expression  = "resource.name.extract('/secrets/{name}/versions/').startsWith('${local.secrets_prefix}') && !(resource.name.extract('/secrets/{name}/versions/').startsWith('${local.secrets_prefix}connections---') || resource.name.extract('/secrets/{name}/versions/').startsWith('${local.secrets_prefix}shared---') || resource.name.extract('/secrets/{name}/versions/').startsWith('${local.secrets_prefix}users---')) && (resource.name.extract('/secrets/{name}/versions/').endsWith('_API_KEY') || resource.name.extract('/secrets/{name}/versions/').endsWith('_API_TOKEN') || resource.name.extract('/secrets/{name}/versions/').endsWith('_GITHUB_TOKEN'))"
  }
}

# §6.20 AS6: it calls add-on services for agents, which Cloud Run opens only to a named caller. This is the right to call a
# service and no more: roles/run.invoker would also let it start agent jobs.
resource "google_project_iam_custom_role" "service_call" {
  role_id     = replace("${local.name}_service_call", "-", "_")
  title       = "Factory service call"
  permissions = ["run.routes.invoke"]
}

resource "google_project_iam_member" "gw_service_call" {
  project = var.project_id
  role    = google_project_iam_custom_role.service_call.id
  member  = "serviceAccount:${google_service_account.gatekeeper_egress.email}"
}

# ---- add-on services (§6.20 AS4) ---------------------------------------------------------------
# Each add-on runs as an account of its own, which the control plane creates in the agent identity project and grants that
# add-on's folder of this bucket. That needs the bucket's administrator role, as for agent memory (cp_mind_admin).
resource "google_storage_bucket_iam_member" "cp_addons_admin" {
  bucket = google_storage_bucket.addons.name
  role   = "roles/storage.admin"
  member = "serviceAccount:${google_service_account.control_plane.email}"
}

# The control plane presents this token to the egress for vendor discovery. It never reads provider keys (S1).
resource "google_secret_manager_secret_iam_member" "cp_egress_token" {
  secret_id = "${local.secrets_prefix}FACTORY_GATEKEEPER_EGRESS_TOKEN"
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_secret_manager_secret_iam_member" "gw_runtime_secrets" {
  for_each  = toset(["FACTORY_GATEKEEPER_EGRESS_TOKEN"])
  secret_id = "${local.secrets_prefix}${each.value}"
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.gatekeeper_egress.email}"
}

# Per-agent Discord bot tokens named <prefix><agent>_DISCORD_BOT_TOKEN. The condition cannot see other factory secrets.
resource "google_project_iam_member" "gw_discord_bot_tokens" {
  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = "serviceAccount:${google_service_account.gatekeeper_egress.email}"
  condition {
    title       = "discord-bot-tokens-only"
    description = "Egress may read only prefixed Discord bot token secrets"
    expression  = "resource.name.extract('/secrets/{name}/versions/').startsWith('${local.secrets_prefix}') && resource.name.extract('/secrets/{name}/versions/').endsWith('_DISCORD_BOT_TOKEN')"
  }
}

# ---- gatekeeper-ingress ----------------------------------------------------------------------
resource "google_service_account" "gatekeeper_ingress" {
  account_id   = "${local.name}-dm"
  display_name = "Factory gatekeeper-ingress"
}

# The two tokens gatekeeper-ingress mounts as env (cloud_run.tf). Without them Cloud Run refuses the revision.
resource "google_secret_manager_secret_iam_member" "dm_runtime_secrets" {
  for_each  = toset(["GATEKEEPER_INGRESS_TOKEN", "GATEKEEPER_INGRESS_OPERATOR_TOKEN"])
  secret_id = "${local.secrets_prefix}${each.value}"
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.gatekeeper_ingress.email}"
}

# It listens to Discord as each agent, with that agent's own bot token, and reads no other secret of an agent.
resource "google_project_iam_member" "dm_discord_bot_tokens" {
  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = "serviceAccount:${google_service_account.gatekeeper_ingress.email}"
  condition {
    title       = "discord-bot-tokens-only"
    description = "gatekeeper-ingress may read only prefixed Discord bot token secrets"
    expression  = "resource.name.extract('/secrets/{name}/versions/').startsWith('${local.secrets_prefix}') && resource.name.extract('/secrets/{name}/versions/').endsWith('_DISCORD_BOT_TOKEN')"
  }
}

resource "google_secret_manager_secret_iam_member" "dm_discord_token" {
  count     = var.discord_secret_name != "" ? 1 : 0
  secret_id = var.discord_secret_name
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.gatekeeper_ingress.email}"
}

resource "google_secret_manager_secret_iam_member" "dm_buzz_secret" {
  count     = var.buzz_invite_code_secret_name != "" ? 1 : 0
  secret_id = var.buzz_invite_code_secret_name
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.gatekeeper_ingress.email}"
}

# Cloudflare Tunnel token: the installer writes the adopter-supplied token into Secret Manager; Terraform only grants read.
resource "google_secret_manager_secret_iam_member" "dm_cloudflare_tunnel_token" {
  count     = var.enable_cloudflare_tunnel ? 1 : 0
  secret_id = var.cloudflare_tunnel_token_secret_name
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.gatekeeper_ingress.email}"
}

# ---- static agents (one SA each, scoped to own mind prefix) ----------------------------------
resource "google_service_account" "agent" {
  for_each     = var.agents
  account_id   = "${local.name}-ag-${each.key}"
  display_name = "Factory Agent: ${each.key}"
}

resource "google_storage_managed_folder" "agent_mind" {
  for_each      = var.agents
  bucket        = google_storage_bucket.mind.name
  name          = "${each.key}/"
  force_destroy = true
}

resource "google_storage_managed_folder_iam_member" "agent_mind_access" {
  for_each       = var.agents
  bucket         = google_storage_bucket.mind.name
  managed_folder = google_storage_managed_folder.agent_mind[each.key].name
  role           = "roles/storage.objectAdmin"
  member         = "serviceAccount:${google_service_account.agent[each.key].email}"
}

resource "google_secret_manager_secret_iam_member" "agent_secrets" {
  for_each  = { for pair in flatten([for id, a in var.agents : [for s in a.secrets : { agent = id, secret = s }]]) : "${pair.agent}/${pair.secret}" => pair }
  secret_id = "${local.secrets_prefix}${each.value.secret}"
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.agent[each.value.agent].email}"
}
