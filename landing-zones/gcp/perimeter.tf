# ============================================================================================
# Service perimeter — agents reach only this factory's Google-hosted services (DESIGN_AUTHORITY §6.3.1 E6)
#
# Needs an organization and an Access Context Manager policy, so it is off until var.perimeter is set. The installer warns
# while it is off. Start with mode = "dry_run" (violations are logged, not blocked), then switch to "enforced".
# UNPROVEN: planned with a mocked provider only. Prove it in a test project before relying on it (GAP-493).
# ============================================================================================

locals {
  perimeter_on = var.perimeter != null
  perimeter_projects = local.perimeter_on ? [
    "projects/${data.google_project.current.number}",
    "projects/${data.google_project.agent_identity[0].number}",
  ] : []
  # Callers outside the VPC that must still work: the people and pipelines that install the factory, and its own builds,
  # which run on Google-managed workers.
  perimeter_callers = local.perimeter_on ? concat(var.perimeter.operators, [
    "serviceAccount:${google_service_account.cloudbuild.email}",
    "serviceAccount:${google_service_account.skill_checker.email}",
  ]) : []
}

data "google_project" "agent_identity" {
  count      = local.perimeter_on ? 1 : 0
  project_id = var.agent_identity_project_id
}

resource "google_access_context_manager_service_perimeter" "factory" {
  count                     = local.perimeter_on ? 1 : 0
  parent                    = "accessPolicies/${var.perimeter.access_policy_id}"
  name                      = "accessPolicies/${var.perimeter.access_policy_id}/servicePerimeters/${replace(local.name, "-", "_")}"
  title                     = "${local.name} agents"
  use_explicit_dry_run_spec = var.perimeter.mode == "dry_run"

  dynamic "status" {
    for_each = var.perimeter.mode == "enforced" ? [1] : []
    content {
      resources           = local.perimeter_projects
      restricted_services = var.perimeter_services
      ingress_policies {
        ingress_from {
          identities = local.perimeter_callers
          sources { access_level = "*" }
        }
        ingress_to {
          resources = ["*"]
          operations { service_name = "*" }
        }
      }
    }
  }

  dynamic "spec" {
    for_each = var.perimeter.mode == "dry_run" ? [1] : []
    content {
      resources           = local.perimeter_projects
      restricted_services = var.perimeter_services
      ingress_policies {
        ingress_from {
          identities = local.perimeter_callers
          sources { access_level = "*" }
        }
        ingress_to {
          resources = ["*"]
          operations { service_name = "*" }
        }
      }
    }
  }
}

# ---- private address for the control plane, used by agents ------------------------------------
# An internal load balancer in this VPC. Like the gatekeeper-egress listener, it is plain HTTP inside the VPC.
resource "google_compute_subnetwork" "proxy" {
  count         = local.perimeter_on ? 1 : 0
  name          = "${local.name}-proxy"
  ip_cidr_range = var.proxy_cidr
  region        = var.region
  network       = google_compute_network.factory.id
  purpose       = "REGIONAL_MANAGED_PROXY"
  role          = "ACTIVE"
}

resource "google_compute_address" "agent_control_plane" {
  count        = local.perimeter_on ? 1 : 0
  name         = "${local.name}-cp-internal-ip"
  region       = var.region
  subnetwork   = google_compute_subnetwork.services.id
  address_type = "INTERNAL"
  address      = cidrhost(var.services_cidr, 10)
}

locals {
  agent_control_plane_on = local.perimeter_on && local.images_ready
}

resource "google_compute_region_network_endpoint_group" "agent_control_plane" {
  count                 = local.agent_control_plane_on ? 1 : 0
  name                  = "${local.name}-cp-internal-neg"
  network_endpoint_type = "SERVERLESS"
  region                = var.region
  cloud_run {
    service = google_cloud_run_v2_service.control_plane[0].name
  }
}

resource "google_compute_region_backend_service" "agent_control_plane" {
  count                 = local.agent_control_plane_on ? 1 : 0
  name                  = "${local.name}-cp-internal"
  region                = var.region
  protocol              = "HTTP"
  load_balancing_scheme = "INTERNAL_MANAGED"
  backend {
    group = google_compute_region_network_endpoint_group.agent_control_plane[0].id
  }
}

resource "google_compute_region_url_map" "agent_control_plane" {
  count           = local.agent_control_plane_on ? 1 : 0
  name            = "${local.name}-cp-internal"
  region          = var.region
  default_service = google_compute_region_backend_service.agent_control_plane[0].id
}

resource "google_compute_region_target_http_proxy" "agent_control_plane" {
  count   = local.agent_control_plane_on ? 1 : 0
  name    = "${local.name}-cp-internal"
  region  = var.region
  url_map = google_compute_region_url_map.agent_control_plane[0].id
}

resource "google_compute_forwarding_rule" "agent_control_plane" {
  count                 = local.agent_control_plane_on ? 1 : 0
  name                  = "${local.name}-cp-internal"
  region                = var.region
  load_balancing_scheme = "INTERNAL_MANAGED"
  target                = google_compute_region_target_http_proxy.agent_control_plane[0].id
  port_range            = "80"
  ip_address            = google_compute_address.agent_control_plane[0].id
  network               = google_compute_network.factory.id
  subnetwork            = google_compute_subnetwork.services.id
  depends_on            = [google_compute_subnetwork.proxy]
}

resource "google_dns_managed_zone" "factory_internal" {
  count      = local.perimeter_on ? 1 : 0
  name       = "${local.name}-internal"
  dns_name   = "factory.internal."
  visibility = "private"
  private_visibility_config {
    networks { network_url = google_compute_network.factory.id }
  }
  depends_on = [google_project_service.apis]
}

resource "google_dns_record_set" "agent_control_plane" {
  count        = local.perimeter_on ? 1 : 0
  managed_zone = google_dns_managed_zone.factory_internal[0].name
  name         = "${local.agent_control_plane_host}."
  type         = "A"
  ttl          = 300
  rrdatas      = [google_compute_address.agent_control_plane[0].address]
}

resource "google_compute_firewall" "agents_allow_control_plane" {
  count              = local.perimeter_on ? 1 : 0
  name               = "${local.name}-agents-allow-cp"
  network            = google_compute_network.factory.id
  direction          = "EGRESS"
  priority           = 1000
  target_tags        = ["factory-agent", "factory-addon"]
  destination_ranges = ["${cidrhost(var.services_cidr, 10)}/32"]
  allow {
    protocol = "tcp"
    ports    = ["80"]
  }
}
