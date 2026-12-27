# Shared Artifact Registry for dynamically-built agent images
# Cloud Build pushes here; Cloud Run Jobs pull from here.
resource "google_artifact_registry_repository" "dynamic_agents" {
  location      = var.region
  repository_id = "${local.name}-agents"
  description   = "Agent Factory dynamic agent images (PaaS-built)"
  format        = "DOCKER"

  # L4: a tag is written once. The control plane must be a release that reuses a published tag instead of pushing it again;
  # deploy that release with this setting or before it.
  docker_config {
    immutable_tags = true
  }

  cleanup_policy_dry_run = false
  cleanup_policies {
    id     = "keep-last-10"
    action = "KEEP"
    most_recent_versions {
      keep_count = 10
    }
  }
  # Every agent's image is in one package, told apart by tag, so a tagged image may belong to a running agent and is
  # never deleted here. Untagged images go after 30 days.
  cleanup_policies {
    id     = "delete-old-untagged"
    action = "DELETE"
    condition {
      tag_state  = "UNTAGGED"
      older_than = "2592000s"
    }
  }
}

output "artifact_registry_repo" {
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.dynamic_agents.repository_id}"
  description = "Artifact Registry repo URI for dynamic agent images"
}

# Platform images (control-plane, gatekeeper-ingress/egress, console, agent runtime) mirrored by the
# installer from the published release by DIGEST, so GCP runs byte-identical images to AWS.
resource "google_artifact_registry_repository" "platform" {
  location      = var.region
  repository_id = "${local.name}-platform"
  description   = "Agent Factory platform images mirrored from the published release (by digest)"
  format        = "DOCKER"
  docker_config {
    immutable_tags = true
  }
}

output "platform_registry" {
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.platform.repository_id}"
  description = "Where the installer mirrors release image digests before apply"
}
