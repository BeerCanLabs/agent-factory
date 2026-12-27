# Plan-only tests with a mocked provider: no credentials, no network, no live project. Example values only.
# Run: terraform init -backend=false && terraform test (Terraform >= 1.11).
mock_provider "google" {
  mock_data "google_compute_zones" {
    defaults = { names = ["us-central1-a", "us-central1-b"] }
  }
  mock_data "google_project" {
    defaults = { number = "123456789012" }
  }
}

variables {
  project_id                = "acme-factory-01"
  agent_identity_project_id = "acme-factory-01-agents"
  ingress_mode              = "cidrs"
  ingress_cidrs             = ["192.0.2.0/24"]
  base_domain               = "example.com"
  enable_console            = true
  console_hostname          = "factory.example.com"
  control_plane_image       = "registry.example.com/control-plane@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  gatekeeper_ingress_image  = "registry.example.com/gatekeeper-ingress@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  gatekeeper_egress_image   = "registry.example.com/gatekeeper-egress@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  console_image             = "registry.example.com/console@sha256:0000000000000000000000000000000000000000000000000000000000000000"
}

run "defaults" {
  command = plan
  assert {
    condition     = google_artifact_registry_repository.dynamic_agents.docker_config[0].immutable_tags
    error_message = "an agent image tag is written once (L4)"
  }
  assert {
    condition     = google_storage_bucket.ledger_worm.retention_policy[0].is_locked == false
    error_message = "the permanent retention lock must be off by default"
  }
  assert {
    condition     = google_cloud_run_v2_service.console[0].template[0].containers[0].resources[0].cpu_idle == true
    error_message = "console CPU is billed only while it serves a request"
  }
  assert {
    condition     = google_cloud_run_v2_service.control_plane[0].template[0].containers[0].resources[0].cpu_idle == false && google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers[0].resources[0].cpu_idle == false
    error_message = "the control plane and gatekeeper-ingress work between requests"
  }
  assert {
    condition     = length(google_access_context_manager_service_perimeter.factory) == 0 && length(google_compute_forwarding_rule.agent_control_plane) == 0
    error_message = "no perimeter and no internal load balancer unless chosen"
  }
}

run "enterprise_settings" {
  command = plan
  variables {
    egress_mode                    = "nat"
    gatekeeper_egress_machine_type = "e2-medium"
    ledger_retention_days          = 730
    log_retention_days             = 365
    lock_ledger_retention          = true
  }
  assert {
    condition     = google_compute_instance.gatekeeper_egress[0].machine_type == "e2-medium"
    error_message = "machine type"
  }
  assert {
    condition     = tonumber(google_storage_bucket.ledger_worm.retention_policy[0].retention_period) == 730 * 86400 && google_storage_bucket.ledger_worm.retention_policy[0].is_locked
    error_message = "ledger retention"
  }
  assert {
    condition     = google_logging_project_bucket_config.default.retention_days == 365
    error_message = "log retention"
  }
}

run "perimeter_dry_run" {
  command = plan
  variables {
    perimeter = { access_policy_id = "123456", operators = ["user:admin@example.com"] }
  }
  assert {
    condition     = google_access_context_manager_service_perimeter.factory[0].use_explicit_dry_run_spec && length(google_access_context_manager_service_perimeter.factory[0].status) == 0
    error_message = "dry run is the default and blocks nothing"
  }
}

run "perimeter_enforced" {
  command = plan
  variables {
    perimeter = { access_policy_id = "123456", mode = "enforced", operators = ["user:admin@example.com"] }
  }
  assert {
    condition     = length(google_access_context_manager_service_perimeter.factory[0].status) == 1 && contains(google_access_context_manager_service_perimeter.factory[0].status[0].restricted_services, "run.googleapis.com")
    error_message = "the perimeter must be enforced and cover Cloud Run"
  }
  assert {
    condition     = google_compute_firewall.agents_allow_google_apis.destination_ranges == toset(["199.36.153.4/30"])
    error_message = "agents must lose the general Google range"
  }
  assert {
    condition     = local.agent_control_plane_url == "http://control-plane.factory.internal" && google_compute_firewall.agents_allow_control_plane[0].destination_ranges == toset(["10.0.1.10/32"])
    error_message = "agents must reach the control plane at its private address"
  }
}

run "identity_project_must_be_separate" {
  command = plan
  variables {
    agent_identity_project_id = "acme-factory-01"
  }
  expect_failures = [var.agent_identity_project_id]
}

run "perimeter_needs_an_operator" {
  command = plan
  variables {
    perimeter = { access_policy_id = "123456", operators = [] }
  }
  expect_failures = [var.perimeter]
}
