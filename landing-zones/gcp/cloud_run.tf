# ============================================================================================
# Cloud Run Services & Jobs — Agent Factory GCP Landing Zone
# Equivalent to landing-zones/aws/ecs.tf.
# Services: control-plane, console, gatekeeper-egress, gatekeeper-ingress
# Jobs: agents (scale to 0; woken by control plane)
# ============================================================================================

locals {
  images_ready   = var.control_plane_image != "" && var.gatekeeper_ingress_image != "" && var.gatekeeper_egress_image != ""
  ar_repo_prefix = "${var.region}-docker.pkg.dev/${var.project_id}/${local.name}-agents/dynamic"
  # Map of static agent IDs to their Cloud Run Job names (passed to FACTORY_CLOUDRUN_JOBS)
  agent_job_map  = join(",", [for id, _ in var.agents : "${id}:${local.name}-ag-${id}"])
  secrets_prefix = "${local.name}-"
  # Cloud Run's deterministic URL (https://<service>-<project-number>.<region>.run.app). The control plane forwards
  # api./api/v1/hooks/* to gatekeeper-ingress by this URL; computing it avoids a cp <-> ingress dependency cycle.
  gatekeeper_ingress_url = "https://${local.name}-dm-${data.google_project.current.number}.${var.region}.run.app"
  # The control plane's deterministic Cloud Run URL: what in-VPC callers (console, gatekeeper-ingress, agents) use. Its host
  # must be in FACTORY_ALLOWED_HOSTS (the control plane 404s any other Host), and computing it avoids a self-reference.
  control_plane_url  = "https://${local.name}-cp-${data.google_project.current.number}.${var.region}.run.app"
  control_plane_host = trimprefix(local.control_plane_url, "https://")
  # What agents use. With a perimeter it is a private address in this VPC (perimeter.tf), so agents need no run.app access.
  agent_control_plane_host = "control-plane.factory.internal"
  agent_control_plane_url  = local.perimeter_on ? "http://${local.agent_control_plane_host}" : local.control_plane_url
  # Sign-in hosts (mirrors the AWS landing zone). A sign-in started on the console host finishes there, so its session
  # cookie lands where people browse; the console proxies /api/v1/* to the control plane.
  # Console origin follows the console hostname even when the external load balancer is off.
  console_origin        = (var.enable_console && var.console_hostname != "") ? "https://${var.console_hostname}" : ""
  console_extra_origins = [for h in var.console_extra_hostnames : "https://${h}"]
  login_base_url        = var.factory_login_base_url != "" ? var.factory_login_base_url : (local.auth_hostname != "" ? "https://${local.auth_hostname}" : "")
  login_allowed_origins = length(var.factory_login_allowed_origins) > 0 ? var.factory_login_allowed_origins : distinct(compact(concat([local.auth_hostname != "" ? "https://${local.auth_hostname}" : "", local.console_origin], local.console_extra_origins)))
}

# ---- control plane -----------------------------------------------------------
resource "google_cloud_run_v2_service" "control_plane" {
  count    = local.images_ready ? 1 : 0
  name     = "${local.name}-cp"
  location = var.region
  # A1: default path is the Cloud Armor-protected Load Balancer and internal VPC services.
  ingress = local.run_ingress

  template {
    service_account       = google_service_account.control_plane.email
    execution_environment = "EXECUTION_ENVIRONMENT_GEN2"

    # LG1: single ledger writer
    scaling {
      min_instance_count = 1
      max_instance_count = 1
    }

    vpc_access {
      network_interfaces {
        network    = google_compute_network.factory.id
        subnetwork = google_compute_subnetwork.services.id
      }
      egress = "PRIVATE_RANGES_ONLY"
    }

    # R1: durable versioned GCS state bucket mounted at /data
    volumes {
      name = "factory-state"
      gcs {
        bucket    = google_storage_bucket.state.name
        read_only = false
      }
    }

    containers {
      image = var.control_plane_image

      ports {
        container_port = 8088
      }

      startup_probe {
        tcp_socket {
          port = 8088
        }
        initial_delay_seconds = 2
        period_seconds        = 5
        timeout_seconds       = 3
        failure_threshold     = 120
      }

      # Always-allocated CPU: checkpoints, schedules and run reconciliation happen between requests.
      resources {
        cpu_idle = false
        limits = {
          cpu    = var.control_plane_cpu
          memory = var.control_plane_memory
        }
      }

      volume_mounts {
        name       = "factory-state"
        mount_path = "/data"
      }

      # --- Factory core config ---
      # PORT is reserved on Cloud Run: it sets PORT from ports.container_port, so the module never passes it.
      env {
        name  = "FACTORY_RUNTIME"
        value = "cloudrun"
      }
      env {
        name  = "FACTORY_DEPLOY_PROVIDER"
        value = "gcp"
      }
      env {
        name  = "FACTORY_SYSTEMS_IMPORT"
        value = var.systems_import
      }
      env {
        name  = "FACTORY_GCP_PROJECT"
        value = var.project_id
      }
      env {
        name  = "FACTORY_GCP_REGION"
        value = var.region
      }
      env {
        name  = "FACTORY_CLOUDRUN_JOBS"
        value = local.agent_job_map
      }
      env {
        name  = "FACTORY_GCP_VPC_NETWORK"
        value = google_compute_network.factory.id
      }
      env {
        name  = "FACTORY_GCP_AGENTS_SUBNET"
        value = google_compute_subnetwork.agents.id
      }
      env {
        name  = "FACTORY_ARTIFACT_REGISTRY"
        value = local.ar_repo_prefix
      }
      env {
        name  = "FACTORY_BUILDER_SA"
        value = google_service_account.cloudbuild.email
      }
      env {
        name  = "FACTORY_SKILL_CHECKER_SA"
        value = google_service_account.skill_checker.email
      }
      env {
        name  = "FACTORY_ACCOUNTANT_SA"
        value = google_service_account.accountant.email
      }
      env {
        name  = "FACTORY_GCP_BILLING_DATASET"
        value = google_bigquery_dataset.billing_export.dataset_id
      }
      env {
        name  = "FACTORY_AGENT_SOURCE_TOKEN_HOSTS"
        value = join(",", var.agent_source_token_hosts)
      }
      env {
        name  = "FACTORY_AGENT_SOURCE_TOKEN_SECRET"
        value = var.agent_source_token_secret_name
      }
      env {
        # The control plane address every run is given (FACTORY_URL in the agent's container).
        name  = "FACTORY_PUBLIC_URL"
        value = local.agent_control_plane_url
      }
      env {
        # Agent service accounts are created here, never in the factory project (S1).
        name  = "FACTORY_GCP_AGENT_IDENTITY_PROJECT"
        value = var.agent_identity_project_id
      }
      env {
        name  = "FACTORY_RUNTIME_IMAGE"
        value = var.shared_runtime_image
      }
      env {
        # RT10: the image and size of an agent's container when an admin gives it a workspace.
        name  = "FACTORY_WORKSPACE_IMAGE"
        value = var.workspace_image
      }
      env {
        name  = "FACTORY_WORKSPACE_CPU"
        value = tostring(var.workspace_cpu)
      }
      env {
        name  = "FACTORY_WORKSPACE_MEMORY_MIB"
        value = tostring(var.workspace_memory_mib)
      }
      env {
        name  = "FACTORY_RUNTIME_COMMIT"
        value = var.shared_runtime_commit
      }
      env {
        name  = "FACTORY_RUNTIME_REPO"
        value = var.shared_runtime_repo
      }
      env {
        name  = "FACTORY_REPOSITORY_AGENT_IDS"
        value = var.repository_agent_ids
      }
      env {
        name  = "FACTORY_SKILL_PACKAGES_URI"
        value = "gcs://${google_storage_bucket.config.name}/skill-packages"
      }
      env {
        name  = "FACTORY_ADDON_HOST"
        value = "cloudrun"
      }
      env {
        name  = "FACTORY_ADDON_FAMILY"
        value = local.name
      }
      env {
        name  = "FACTORY_GCP_PROJECT_NUMBER"
        value = tostring(data.google_project.current.number)
      }
      env {
        name  = "FACTORY_GCP_SERVICES_SUBNET"
        value = google_compute_subnetwork.services.id
      }
      env {
        name  = "FACTORY_ADDON_DATA_BUCKET"
        value = google_storage_bucket.addons.name
      }
      env {
        name  = "FACTORY_URL"
        value = local.control_plane_url
      }
      env {
        name  = "FACTORY_PUBLIC_BASE_URL"
        value = local.api_hostname != "" ? "https://${local.api_hostname}" : ""
      }
      env {
        name  = "FACTORY_LOGIN_BASE_URL"
        value = local.login_base_url
      }
      env {
        name  = "FACTORY_LOGIN_ALLOWED_ORIGINS"
        value = join(",", local.login_allowed_origins)
      }
      env {
        # A sign-in that finishes on the console origin lands in the console (#1003); empty keeps the legacy /ui landing.
        name  = "FACTORY_CONSOLE_BASE_URL"
        value = local.console_origin
      }
      env {
        # Control plane answers only these Host headers; anything else gets 404 (defense in depth behind the LB 404).
        name  = "FACTORY_ALLOWED_HOSTS"
        value = join(",", compact(concat(local.lb_hosts, [local.control_plane_host, local.perimeter_on ? local.agent_control_plane_host : ""])))
      }
      env {
        # How many addresses the proxies in front append to X-Forwarded-For: the load balancer adds the caller's and its
        # own, and Cloudflare, when it is the only way in, adds one before them. Too high a number would trust an address
        # the caller wrote. From Google's documentation; not yet seen on a live request.
        name  = "FACTORY_TRUSTED_PROXY_COUNT"
        value = var.ingress_mode == "cloudflare" ? "3" : "2"
      }
      env {
        # Webhook wake path: gatekeeper-ingress is internal only; third-party hooks arrive at api./api/v1/hooks/* and
        # the control plane forwards them here (raw body + signature headers; gatekeeper-ingress verifies).
        name  = "GATEKEEPER_INGRESS_URL"
        value = local.gatekeeper_ingress_url
      }
      env {
        name  = "FACTORY_GATEKEEPER_EGRESS_URL"
        value = local.gw_url
      }
      env {
        name  = "FACTORY_GATEKEEPER_EGRESS_HELD_SECRETS"
        value = join(",", var.provider_secret_names)
      }
      env {
        name  = "FACTORY_MODEL_CATALOG"
        value = var.model_catalog
      }
      env {
        name  = "FACTORY_DEFAULT_MODEL"
        value = var.default_model
      }
      env {
        name  = "FACTORY_EVENT_BUS"
        value = "pubsub:projects/${var.project_id}/topics/${google_pubsub_topic.events.name}"
      }

      # --- Durable state paths on /data (GCS volume mount, R1) ---
      env {
        # Everything the factory keeps and has no setting of its own below: approvals, model catalog and access, and the
        # rest. Without it these would sit beside the ledger, on temporary disk.
        name  = "FACTORY_DATA_DIR"
        value = "/data"
      }
      env {
        name  = "FACTORY_REGISTRY_DIR"
        value = "/data/registry"
      }
      env {
        name  = "FACTORY_POLICIES_DIR"
        value = "/data/policies"
      }
      env {
        name  = "FACTORY_RUNS_DIR"
        value = "/data/runs"
      }
      env {
        name  = "FACTORY_RUNS_STORE_URI"
        value = "gcs://${google_storage_bucket.state.name}/runs"
      }
      env {
        # The bucket mounted at /data. A new instance reads the state files from it while the old one still serves, and after
        # the handover reads again only what changed (LG1).
        name  = "FACTORY_DATA_STORE_URI"
        value = "gcs://${google_storage_bucket.state.name}"
      }
      env {
        name  = "NODE_OPTIONS"
        value = "--max-old-space-size=${var.control_plane_max_old_space_mb}"
      }
      env {
        name  = "FACTORY_SYSTEMS_DIR"
        value = "/data/systems"
      }
      env {
        name  = "FACTORY_SKILLS_DIR"
        value = "/data/skills"
      }
      env {
        name  = "FACTORY_GROUPS_DIR"
        value = "/data/groups"
      }
      env {
        name  = "FACTORY_TEAMS_DIR"
        value = "/data/teams"
      }
      env {
        # RT9: only for the warning an admin gets before the project runs out of room.
        name  = "FACTORY_CLOUD_TASK_LIMIT"
        value = tostring(var.cloud_task_limit)
      }
      env {
        name  = "FACTORY_ADDONS_DIR"
        value = "/data/addons"
      }
      env {
        # Packages stored before the bucket was configured; the control plane copies them up from here.
        name  = "FACTORY_SKILL_PACKAGES_DIR"
        value = "/data/skill-packages"
      }
      env {
        name  = "FACTORY_SCHEDULES_PATH"
        value = "/data/schedules.json"
      }
      env {
        name  = "FACTORY_BUDGETS_PATH"
        value = "/data/budgets.json"
      }
      env {
        name  = "FACTORY_CONFIG_STORE_URI"
        value = "gcs://${google_storage_bucket.config.name}/configs"
      }

      # --- Ledger (local /tmp hydrated from & flushed to WORM GCS bucket, LG1/LG2) ---
      env {
        name  = "FACTORY_LEDGER_PATH"
        value = "/tmp/ledger.jsonl"
      }
      env {
        name  = "FACTORY_LEDGER_WORM_URI"
        value = "gcs://${google_storage_bucket.ledger_worm.name}/ledger"
      }
      env {
        # A crash loses at most this much of the ledger. A start reads the checkpoints back within Cloud Run's 240 seconds:
        # the control plane merges them as they pile up. A release that does not merge them needs a longer interval.
        name  = "FACTORY_LEDGER_CHECKPOINT_SECONDS"
        value = "10"
      }
      env {
        # LG1: Cloud Run starts a new instance before it stops the old one, and they share no disk. The lease is an object
        # both can see: the new instance asks for it, and the old one ships its last rows before it lets go. The old one then
        # stands still until Cloud Run ends it, so this service must have no liveness probe.
        name  = "FACTORY_LEDGER_LEASE_URI"
        value = "gcs://${google_storage_bucket.state.name}/lease/ledger.json"
      }
      env {
        name  = "FACTORY_LEDGER_RETENTION_DAYS"
        value = tostring(var.ledger_retention_days)
      }

      # --- Auth state: the ledger lives on /tmp and the control plane keeps its other documents next to the ledger, so
      # without these URIs first-run setup, identity-provider config, people, grants, keys and sessions vanish on every
      # restart or new revision and first-run setup reopens. Versioned GCS documents instead. ---
      env {
        name  = "FACTORY_PRINCIPALS_STORE_URI"
        value = "gcs://${google_storage_bucket.state.name}/auth/principals"
      }
      env {
        name  = "FACTORY_GRANTS_STORE_URI"
        value = "gcs://${google_storage_bucket.state.name}/auth/grants"
      }
      env {
        name  = "FACTORY_KEYS_STORE_URI"
        value = "gcs://${google_storage_bucket.state.name}/auth/keys"
      }
      env {
        name  = "FACTORY_SPEAK_AS_STORE_URI"
        value = "gcs://${google_storage_bucket.state.name}/auth/speak-as"
      }
      env {
        name  = "FACTORY_IDP_CONFIG_STORE_URI"
        value = "gcs://${google_storage_bucket.state.name}/auth/idp-config"
      }
      env {
        name  = "FACTORY_SETUP_STORE_URI"
        value = "gcs://${google_storage_bucket.state.name}/auth/setup"
      }
      env {
        name  = "FACTORY_MCP_OAUTH_STORE_URI"
        value = "gcs://${google_storage_bucket.state.name}/auth/mcp-oauth"
      }
      env {
        name  = "FACTORY_SESSIONS_STORE_URI"
        value = "gcs://${google_storage_bucket.state.name}/auth/sessions"
      }
      env {
        name  = "FACTORY_REVOCATION_STORE_URI"
        value = "gcs://${google_storage_bucket.state.name}/auth/revocations"
      }
      env {
        name  = "FACTORY_RECOVERY_OUTBOX_URI"
        value = "gcs://${google_storage_bucket.state.name}/auth/recovery-outbox"
      }

      # --- Secrets backend (K2-K5) ---
      env {
        name  = "FACTORY_SECRETS_GCP_PROJECT"
        value = var.project_id
      }
      env {
        name  = "FACTORY_SECRETS_GCP_PREFIX"
        value = local.secrets_prefix
      }

      # --- Auth & Cloudflare Access (A2) ---
      env {
        name  = "FACTORY_ACCESS_TEAM_DOMAIN"
        value = var.access_team_domain
      }
      env {
        name  = "FACTORY_ACCESS_AUD"
        value = var.access_aud
      }
      env {
        name  = "FACTORY_ADMIN_EMAILS"
        value = var.admin_emails
      }
      # #865: first-admin setup. Only the digest and expiry of the installer's one-time token.
      env {
        name  = "FACTORY_BOOTSTRAP_TOKEN_SHA256"
        value = var.bootstrap_token_sha256
      }
      env {
        name  = "FACTORY_BOOTSTRAP_TOKEN_EXPIRES_AT"
        value = var.bootstrap_token_expires_at
      }
      env {
        name  = "FACTORY_OIDC_ISSUER"
        value = var.oidc_issuer
      }
      env {
        name  = "FACTORY_OIDC_AUDIENCE"
        value = var.oidc_audience
      }
      env {
        name  = "FACTORY_OIDC_ROLES_CLAIM"
        value = var.oidc_roles_claim
      }

      # --- Memory store ---
      env {
        name  = "FACTORY_MIND_BUCKET"
        value = google_storage_bucket.mind.name
      }
      env {
        name  = "MEMORY_STORE_DIR"
        value = "/tmp/mind"
      }
      env {
        name  = "MEMORY_STORE_URI"
        value = "gcs://${google_storage_bucket.mind.name}"
      }
      env {
        name  = "MEMORY_EPHEMERAL_DIR"
        value = "/tmp/ephemeral"
      }
      env {
        name  = "FACTORY_DEFAULT_POLICY"
        value = jsonencode({ routes = [] })
      }

      # The key that signs sign-in and run tokens. The control plane reads it by this name; no other service is given it.
      # The gatekeeper-egress checks run tokens with the public half, so it can tell whose they are and never make one (S1).
      env {
        name  = "FACTORY_RUN_TOKEN_ALG"
        value = "ES256"
      }
      env {
        name  = "FACTORY_AS_SIGNING_KEY_SECRET"
        value = "FACTORY_AS_SIGNING_KEY"
      }

      # --- Platform Secrets (seeded out-of-band in Secret Manager per K5) ---
      env {
        name = "FACTORY_TOKEN"
        value_source {
          secret_key_ref {
            secret  = "${local.secrets_prefix}FACTORY_TOKEN"
            version = "latest"
          }
        }
      }
      env {
        name = "FACTORY_CALLBACK_SIGNING_KEY"
        value_source {
          secret_key_ref {
            secret  = "${local.secrets_prefix}FACTORY_CALLBACK_SIGNING_KEY"
            version = "latest"
          }
        }
      }
      env {
        name = "GATEKEEPER_INGRESS_TOKEN"
        value_source {
          secret_key_ref {
            secret  = "${local.secrets_prefix}GATEKEEPER_INGRESS_TOKEN"
            version = "latest"
          }
        }
      }
      env {
        name = "FACTORY_GATEKEEPER_EGRESS_TOKEN"
        value_source {
          secret_key_ref {
            secret  = "${local.secrets_prefix}FACTORY_GATEKEEPER_EGRESS_TOKEN"
            version = "latest"
          }
        }
      }
      # The gatekeepers sign in to this control plane with these two installer-made keys. Registering their hashes at
      # start (service-key-seed.ts) is what lets /api/v1/gatekeeper-egress/routes and the ingress's calls answer 200
      # instead of 401. It is idempotent, so a fresh install and every upgrade run it; a revoked key stays revoked.
      env {
        name = "FACTORY_SEED_KEY_GATEKEEPER_EGRESS"
        value_source {
          secret_key_ref {
            secret  = "${local.secrets_prefix}FACTORY_GATEKEEPER_EGRESS_TOKEN"
            version = "latest"
          }
        }
      }
      env {
        name = "FACTORY_SEED_KEY_GATEKEEPER_INGRESS"
        value_source {
          secret_key_ref {
            secret  = "${local.secrets_prefix}GATEKEEPER_INGRESS_OPERATOR_TOKEN"
            version = "latest"
          }
        }
      }
    }
  }

  depends_on = [
    google_artifact_registry_repository.dynamic_agents,
    google_project_iam_member.cp_secret_create,
    google_project_iam_member.cp_secret_write,
    google_project_iam_member.cp_secret_read,
    google_project_iam_member.cp_secret_grant,
    google_project_iam_member.cp_secret_delete,
    google_project_iam_member.cp_setup_digest_reader,
    google_secret_manager_secret_iam_member.cp_egress_token,
    google_storage_bucket_iam_member.cp_state_admin,
    google_storage_bucket_iam_member.cp_ledger_reader,
    google_storage_bucket_iam_member.cp_ledger_writer,
    google_storage_bucket_iam_member.cp_config_admin,
  ]
}

# Allow the Load Balancer / internal callers to reach the control plane HTTP port
# (Control plane itself enforces A2 Access JWT / Bearer token verification on every request)
resource "google_cloud_run_v2_service_iam_member" "control_plane_public_lb" {
  count    = local.images_ready ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.control_plane[0].name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# ---- console (A2: operator dashboard, holds zero factory credentials) --------
resource "google_cloud_run_v2_service" "console" {
  count    = local.images_ready && var.console_image != "" ? 1 : 0
  name     = "${local.name}-console"
  location = var.region
  ingress  = local.run_ingress

  template {
    service_account = google_service_account.console.email

    scaling {
      min_instance_count = var.console_min_instances
      max_instance_count = 2
    }

    # Reaches the control plane's run.app URL over the VPC (private run.app zone), like gatekeeper-ingress does.
    vpc_access {
      network_interfaces {
        network    = google_compute_network.factory.id
        subnetwork = google_compute_subnetwork.services.id
      }
      egress = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = var.console_image

      ports {
        container_port = 8080
      }

      # CPU is billed only while a request is served: the console does no background work.
      resources {
        cpu_idle = true
        limits = {
          cpu    = "1000m"
          memory = "512Mi"
        }
      }

      env {
        name  = "FACTORY_CONTROL_PLANE_URL"
        value = local.control_plane_url
      }
      env {
        name  = "FACTORY_ENVIRONMENT_LABEL"
        value = var.environment_label != "" ? var.environment_label : upper("gcp ${var.environment}")
      }
      env {
        name  = "FACTORY_CONSOLE_OVERWORLD"
        value = var.enable_overworld ? "on" : "off"
      }
      # The neck the console's Overworld head calls: this deployment's own api host. The console has no built-in default.
      env {
        name  = "FACTORY_API_ORIGIN"
        value = local.api_hostname != "" ? "https://${local.api_hostname}" : ""
      }
      env {
        name  = "FACTORY_CONSOLE_ADDON_UPSTREAM"
        value = "https://${local.name}-addon-{name}-${data.google_project.current.number}.${var.region}.run.app"
      }
      env {
        # AS3: an add-on is open only to callers with the invoker role, so the console names itself to it.
        name  = "FACTORY_CONSOLE_ADDON_IDENTITY"
        value = "google"
      }
    }
  }
}

resource "google_cloud_run_v2_service_iam_member" "console_public_lb" {
  count    = local.images_ready && var.console_image != "" ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.console[0].name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# ---- gatekeeper-ingress ------------------------------------------------------
resource "google_cloud_run_v2_service" "gatekeeper_ingress" {
  count    = local.images_ready ? 1 : 0
  name     = "${local.name}-dm"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"

  # The revision is checked against its secret refs at create time, so the grants must exist first.
  depends_on = [
    google_secret_manager_secret_iam_member.dm_runtime_secrets,
    google_secret_manager_secret_iam_member.dm_cloudflare_tunnel_token,
  ]

  template {
    service_account = google_service_account.gatekeeper_ingress.email

    scaling {
      min_instance_count = 1
      max_instance_count = 1
    }

    vpc_access {
      network_interfaces {
        network    = google_compute_network.factory.id
        subnetwork = google_compute_subnetwork.services.id
      }
      # cloudflared must reach the Cloudflare edge; keep private-only egress when the tunnel is off.
      egress = var.enable_cloudflare_tunnel ? "ALL_TRAFFIC" : "PRIVATE_RANGES_ONLY"
    }

    containers {
      # Name is required only when the cloudflared sidecar is present; omit it on the default path so
      # a no-tier install does not rewrite the existing single-container revision.
      name  = var.enable_cloudflare_tunnel ? "ingress" : null
      image = var.gatekeeper_ingress_image

      ports {
        container_port = 8090
      }

      # ingress_cpu_idle = false is always-allocated CPU: gatekeeper-ingress holds the Discord gateway
      # connection between requests, so it must not be throttled when idle. Cloud Run requires at
      # least 1 vCPU for always-allocated CPU (the API rejects 500m). cpu_idle = false is that path.
      resources {
        cpu_idle = var.ingress_cpu_idle
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }

      env {
        name  = "FACTORY_URL"
        value = local.images_ready ? local.control_plane_url : ""
      }
      env {
        name  = "FACTORY_SECRETS_GCP_PROJECT"
        value = var.project_id
      }
      env {
        name  = "FACTORY_SECRETS_GCP_PREFIX"
        value = local.secrets_prefix
      }

      # Marks the key format (fk_...) so the revision restarts once when an older install's key is re-issued in that
      # format; Cloud Run reads a "latest" secret only when an instance starts.
      env {
        name  = "FACTORY_SERVICE_KEY_FORMAT"
        value = "fk"
      }
      env {
        name = "FACTORY_TOKEN"
        value_source {
          secret_key_ref {
            secret  = "${local.secrets_prefix}GATEKEEPER_INGRESS_OPERATOR_TOKEN"
            version = "latest"
          }
        }
      }
      env {
        name = "GATEKEEPER_INGRESS_TOKEN"
        value_source {
          secret_key_ref {
            secret  = "${local.secrets_prefix}GATEKEEPER_INGRESS_TOKEN"
            version = "latest"
          }
        }
      }
      env {
        name  = "BUZZ_RELAY_URL"
        value = var.buzz_relay_url
      }
      env {
        name  = "BUZZ_GROUPS"
        value = var.buzz_groups
      }
      env {
        name  = "MAX_A2A_HOPS"
        value = tostring(var.buzz_max_a2a_hops)
      }
      dynamic "env" {
        for_each = var.buzz_invite_code_secret_name != "" ? [var.buzz_invite_code_secret_name] : []
        content {
          name = "BUZZ_INVITE_CODE"
          value_source {
            secret_key_ref {
              secret  = env.value
              version = "latest"
            }
          }
        }
      }
    }

    # Optional Cloudflare Free edge: cloudflared sidecar. The tunnel token lives in Secret Manager,
    # written by the installer from the token the adopter handed over — never a plaintext tfvars value.
    dynamic "containers" {
      for_each = var.enable_cloudflare_tunnel ? [1] : []
      content {
        name  = "cloudflared"
        image = "cloudflare/cloudflared:2025.8.1"
        args  = ["tunnel", "--no-autoupdate", "run"]
        env {
          name = "TUNNEL_TOKEN"
          value_source {
            secret_key_ref {
              secret  = var.cloudflare_tunnel_token_secret_name
              version = "latest"
            }
          }
        }
        resources {
          limits = {
            cpu    = "250m"
            memory = "256Mi"
          }
        }
      }
    }
  }
}

# Internal-only ingress prevents internet access; invoker allows VPC callers (control-plane webhook forwarding) to reach gatekeeper-ingress without an extra OIDC hop.
resource "google_cloud_run_v2_service_iam_member" "gatekeeper_ingress_internal_invoker" {
  count    = local.images_ready ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.gatekeeper_ingress[0].name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# ---- static cartridge agents (Cloud Run Jobs, scale to 0) --------------------
resource "google_cloud_run_v2_job" "agents" {
  for_each = var.agents
  name     = "${local.name}-ag-${each.key}"
  location = var.region

  labels = {
    "factory-component" = "agent"
    "factory-agent-id"  = each.key
  }

  depends_on = [
    google_secret_manager_secret_iam_member.agent_secrets,
    google_storage_managed_folder_iam_member.agent_mind_access,
  ]

  template {
    template {
      service_account = google_service_account.agent[each.key].email
      max_retries     = 0
      timeout         = "3600s"

      vpc_access {
        network_interfaces {
          network    = google_compute_network.factory.id
          subnetwork = google_compute_subnetwork.agents.id
          tags       = ["factory-agent"]
        }
        egress = "ALL_TRAFFIC"
      }

      containers {
        name  = "worker"
        image = each.value.image

        resources {
          limits = {
            cpu    = each.value.cpu
            memory = each.value.memory
          }
        }

        env {
          name  = "AGENT_ID"
          value = each.key
        }
        env {
          name  = "MEMORY_DIR"
          value = "/tmp/mind"
        }
        env {
          name  = "MEMORY_PREFIX"
          value = each.key
        }
        env {
          name  = "MEMORY_STORE_URI"
          value = "gcs://${google_storage_bucket.mind.name}"
        }
        env {
          name  = "FACTORY_MIND_BUCKET"
          value = google_storage_bucket.mind.name
        }
        env {
          name  = "FACTORY_URL"
          value = local.images_ready ? local.agent_control_plane_url : ""
        }

        dynamic "env" {
          for_each = each.value.secrets
          content {
            name = env.value
            value_source {
              secret_key_ref {
                secret  = "${local.secrets_prefix}${env.value}"
                version = "latest"
              }
            }
          }
        }
      }
    }
  }
}

# ---- outputs -----------------------------------------------------------------
output "control_plane_url" {
  value       = local.images_ready ? google_cloud_run_v2_service.control_plane[0].uri : ""
  description = "Control plane Cloud Run service URL"
}

output "console_url" {
  value       = local.images_ready && var.console_image != "" ? google_cloud_run_v2_service.console[0].uri : ""
  description = "Console Cloud Run service URL"
}


output "gatekeeper_ingress_url" {
  value       = local.images_ready ? google_cloud_run_v2_service.gatekeeper_ingress[0].uri : ""
  description = "gatekeeper-ingress Cloud Run service URL"
}

output "enable_cloudflare_tunnel" {
  value       = var.enable_cloudflare_tunnel
  description = "Whether cloudflared runs as a sidecar on gatekeeper-ingress"
}

output "cloudflare_tunnel_token_secret_name" {
  value       = var.enable_cloudflare_tunnel ? var.cloudflare_tunnel_token_secret_name : ""
  description = "Secret Manager name of the Cloudflare Tunnel token the installer wrote. Never the token value."
}

output "public_origin_urls" {
  description = "HTTPS origins a later apply can verify. With the load balancer on, DNS points at the LB. With the load balancer off, these Cloud Run URLs (or the tunnel hostnames) are the origins."
  value = {
    control_plane     = local.images_ready ? google_cloud_run_v2_service.control_plane[0].uri : ""
    console           = local.images_ready && var.console_image != "" ? google_cloud_run_v2_service.console[0].uri : ""
    gatekeeper_ingress = local.images_ready ? google_cloud_run_v2_service.gatekeeper_ingress[0].uri : ""
    load_balancer_ip  = local.lb_enabled ? google_compute_global_address.front_door[0].address : ""
  }
}
