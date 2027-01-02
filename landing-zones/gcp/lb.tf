# ============================================================================================
# Front Door Load Balancer & Cloud Armor — Agent Factory GCP Landing Zone (DESIGN_AUTHORITY §6.12 A1)
# Equivalent to landing-zones/aws/alb.tf.
#
# Only the sources chosen by var.ingress_mode may reach the platform's external load balancer:
# cloudflare / cidrs admit var.ingress_cidrs (e.g. Cloudflare's published ranges), open admits any source.
# Cloud Run services accept only internal + Cloud Load Balancing traffic when enable_load_balancer is true
# (INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER). enable_load_balancer = false skips this front door.
# ============================================================================================

locals {
  lb_enabled = var.enable_load_balancer && local.images_ready && local.auth_hostname != "" && local.api_hostname != ""
  core_hosts = [local.auth_hostname, local.api_hostname]
  # Opt-in extra front-door hosts routed like auth/api (same name and default as AWS); default empty.
  lb_hosts        = distinct(concat(local.core_hosts, var.extra_public_hostnames))
  console_enabled = local.lb_enabled && var.enable_console && var.console_image != "" && var.console_hostname != ""
  # The certificate covers the console host whenever one is configured, even before its image is pinned: a cert's
  # host list is immutable, and the old cert cannot be deleted while map entries reference it, so a host list that
  # followed the image would block the apply that adds or removes the console.
  console_host  = local.lb_enabled && var.enable_console && var.console_hostname != "" ? var.console_hostname : ""
  console_hosts = local.console_host != "" ? distinct(concat([local.console_host], var.console_extra_hostnames)) : []
  cert_hosts    = distinct(compact(concat(local.lb_hosts, local.console_hosts, keys(var.extra_service_hostnames))))
  # Cloud Armor rules allow up to 10 CIDR ranges per rule; chunk var.ingress_cidrs into groups of 10. In open mode one
  # rule admits every source ("*" matches IPv4 and IPv6).
  ingress_cidr_chunks = var.ingress_mode == "open" ? [["*"]] : chunklist(var.ingress_cidrs, 10)
  ingress_allow_text  = var.ingress_mode == "cidrs" ? "allowed sources" : var.ingress_mode == "open" ? "any source" : "identity-aware proxy CIDRs"
}

resource "google_compute_security_policy" "front_door" {
  count       = local.armor_enabled ? 1 : 0
  name        = "${local.name}-front-door-armor"
  description = "A1: allow only the sources chosen by var.ingress_mode (cloudflare, cidrs or open) to reach the factory load balancer"

  dynamic "rule" {
    for_each = { for idx, chunk in local.ingress_cidr_chunks : idx => chunk }
    content {
      action   = "allow"
      priority = 1000 + rule.key
      match {
        versioned_expr = "SRC_IPS_V1"
        config {
          src_ip_ranges = rule.value
        }
      }
      description = "Allow ${local.ingress_allow_text} (chunk ${rule.key})"
    }
  }

  rule {
    action   = "deny(403)"
    priority = 2147483647
    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }
    description = "Default deny every source not allowed by ingress_mode"
  }
}

resource "google_compute_global_address" "front_door" {
  count = local.lb_enabled ? 1 : 0
  name  = "${local.name}-front-door-ip"
}

resource "google_compute_region_network_endpoint_group" "control_plane" {
  count                 = local.lb_enabled ? 1 : 0
  name                  = "${local.name}-cp-neg"
  network_endpoint_type = "SERVERLESS"
  region                = var.region
  cloud_run {
    service = google_cloud_run_v2_service.control_plane[0].name
  }
}

resource "google_compute_backend_service" "control_plane" {
  count                 = local.lb_enabled ? 1 : 0
  name                  = "${local.name}-cp-backend"
  protocol              = "HTTP"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  security_policy       = local.armor_enabled ? google_compute_security_policy.front_door[0].id : null

  backend {
    group = google_compute_region_network_endpoint_group.control_plane[0].id
  }
}

resource "google_compute_region_network_endpoint_group" "console" {
  count                 = local.console_enabled ? 1 : 0
  name                  = "${local.name}-console-neg"
  network_endpoint_type = "SERVERLESS"
  region                = var.region
  cloud_run {
    service = google_cloud_run_v2_service.console[0].name
  }
}

resource "google_compute_backend_service" "console" {
  count                 = local.console_enabled ? 1 : 0
  name                  = "${local.name}-console-backend"
  protocol              = "HTTP"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  security_policy       = local.armor_enabled ? google_compute_security_policy.front_door[0].id : null
  backend {
    group = google_compute_region_network_endpoint_group.console[0].id
  }
}

resource "google_compute_region_network_endpoint_group" "extra_services" {
  for_each              = local.lb_enabled ? var.extra_service_hostnames : {}
  name                  = "${local.name}-svc-${substr(md5(each.key), 0, 12)}-neg"
  network_endpoint_type = "SERVERLESS"
  region                = var.region
  cloud_run {
    service = each.value
  }
}

resource "google_compute_backend_service" "extra_services" {
  for_each              = local.lb_enabled ? var.extra_service_hostnames : {}
  name                  = "${local.name}-svc-${substr(md5(each.key), 0, 12)}-be"
  protocol              = "HTTP"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  security_policy       = local.armor_enabled ? google_compute_security_policy.front_door[0].id : null
  backend {
    group = google_compute_region_network_endpoint_group.extra_services[each.key].id
  }
}

# Only auth.<domain> and api.<domain> reach the control plane (the console head, when enabled, is a
# separate Cloud Run service with no VPC access that calls auth./api. like any other client). Every other Host header (including the
# bare LB IP) is answered at the edge with a fixed 404 and never reaches a backend.
resource "google_compute_url_map" "front_door" {
  count           = local.lb_enabled ? 1 : 0
  name            = "${local.name}-front-door-urlmap"
  default_service = google_compute_backend_service.control_plane[0].id

  default_route_action {
    fault_injection_policy {
      abort {
        http_status = 404
        percentage  = 100
      }
    }
  }

  host_rule {
    hosts        = local.lb_hosts
    path_matcher = "control-plane"
  }

  path_matcher {
    name            = "control-plane"
    default_service = google_compute_backend_service.control_plane[0].id
  }

  dynamic "host_rule" {
    for_each = local.console_enabled ? [1] : []
    content {
      hosts        = local.console_hosts
      path_matcher = "console"
    }
  }

  dynamic "path_matcher" {
    for_each = local.console_enabled ? [1] : []
    content {
      name            = "console"
      default_service = google_compute_backend_service.console[0].id
    }
  }

  dynamic "host_rule" {
    for_each = local.lb_enabled ? var.extra_service_hostnames : {}
    content {
      hosts        = [host_rule.key]
      path_matcher = "svc-${substr(md5(host_rule.key), 0, 12)}"
    }
  }

  dynamic "path_matcher" {
    for_each = local.lb_enabled ? var.extra_service_hostnames : {}
    content {
      name            = "svc-${substr(md5(path_matcher.key), 0, 12)}"
      default_service = google_compute_backend_service.extra_services[path_matcher.key].id
    }
  }
}

# Certificate Manager with DNS authorization: issues behind a proxied DNS edge (Cloudflare) because
# validation is a CNAME, not an HTTP probe to the LB IP.
resource "google_certificate_manager_dns_authorization" "front_door" {
  for_each = local.lb_enabled ? toset(local.cert_hosts) : toset([])
  name     = "${local.name}-dnsauth-${replace(each.value, ".", "-")}"
  domain   = each.value
}

resource "google_certificate_manager_certificate" "front_door" {
  count = local.lb_enabled ? 1 : 0
  name  = "${local.name}-front-door-cert"
  managed {
    domains            = local.cert_hosts
    dns_authorizations = [for h in local.cert_hosts : google_certificate_manager_dns_authorization.front_door[h].id]
  }
}

resource "google_certificate_manager_certificate_map" "front_door" {
  count = local.lb_enabled ? 1 : 0
  name  = "${local.name}-front-door-certmap"
}

resource "google_certificate_manager_certificate_map_entry" "front_door" {
  for_each     = local.lb_enabled ? toset(local.cert_hosts) : toset([])
  name         = "${local.name}-cme-${replace(each.value, ".", "-")}"
  map          = google_certificate_manager_certificate_map.front_door[0].name
  certificates = [google_certificate_manager_certificate.front_door[0].id]
  hostname     = each.value
}

resource "google_compute_target_https_proxy" "front_door" {
  count           = local.lb_enabled ? 1 : 0
  name            = "${local.name}-front-door-https-proxy"
  url_map         = google_compute_url_map.front_door[0].id
  certificate_map = "//certificatemanager.googleapis.com/${google_certificate_manager_certificate_map.front_door[0].id}"
}

resource "google_compute_global_forwarding_rule" "https" {
  count                 = local.lb_enabled ? 1 : 0
  name                  = "${local.name}-front-door-https"
  target                = google_compute_target_https_proxy.front_door[0].id
  port_range            = "443"
  ip_address            = google_compute_global_address.front_door[0].address
  load_balancing_scheme = "EXTERNAL_MANAGED"
}

output "load_balancer_ip" {
  value       = local.lb_enabled ? google_compute_global_address.front_door[0].address : ""
  description = "Global External Application Load Balancer IPv4 address (point DNS A records here)"
}

output "dns_records" {
  description = "Records the operator adds at their DNS provider (A to the LB, CNAMEs for certificate DNS authorization)."
  value = local.lb_enabled ? concat(
    [for h in local.cert_hosts : { name = h, type = "A", value = google_compute_global_address.front_door[0].address }],
    [for h in local.cert_hosts : {
      name  = trimsuffix(google_certificate_manager_dns_authorization.front_door[h].dns_resource_record[0].name, ".")
      type  = google_certificate_manager_dns_authorization.front_door[h].dns_resource_record[0].type
      value = trimsuffix(google_certificate_manager_dns_authorization.front_door[h].dns_resource_record[0].data, ".")
    }]
  ) : []
}

# dns_provider = cloud_dns: create the A and certificate-authorization records here (idempotent; shown in plan).
resource "google_dns_record_set" "front_door_a" {
  for_each     = local.lb_enabled && var.dns_provider == "cloud_dns" ? toset(local.cert_hosts) : toset([])
  project      = var.dns_project_id != "" ? var.dns_project_id : var.project_id
  managed_zone = var.dns_managed_zone
  name         = "${each.value}."
  type         = "A"
  ttl          = 300
  rrdatas      = [google_compute_global_address.front_door[0].address]
}

resource "google_dns_record_set" "front_door_cert_auth" {
  for_each     = local.lb_enabled && var.dns_provider == "cloud_dns" ? toset(local.cert_hosts) : toset([])
  project      = var.dns_project_id != "" ? var.dns_project_id : var.project_id
  managed_zone = var.dns_managed_zone
  name         = google_certificate_manager_dns_authorization.front_door[each.value].dns_resource_record[0].name
  type         = google_certificate_manager_dns_authorization.front_door[each.value].dns_resource_record[0].type
  ttl          = 300
  rrdatas      = [google_certificate_manager_dns_authorization.front_door[each.value].dns_resource_record[0].data]
  lifecycle {
    precondition {
      condition     = var.dns_managed_zone != ""
      error_message = "dns_provider = cloud_dns requires dns_managed_zone."
    }
  }
}

# Existing installs stored the uncounted policy. Keep that address on upgrade when Armor stays on.
moved {
  from = google_compute_security_policy.front_door
  to   = google_compute_security_policy.front_door[0]
}
