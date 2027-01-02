# ============================================================================================
# Network — Agent Factory GCP Landing Zone (private-network design, Dec 2026)
#
# - factory VPC (custom mode). No subnet has a Cloud NAT except, in egress_mode = "nat", the
#   dedicated gatekeeper-egress subnet. No service gets an external IP.
#   * services subnet: Cloud Run Direct VPC egress for control-plane / gatekeeper-ingress / console.
#   * agents subnet:   Cloud Run Jobs (cartridges). Firewall denies all egress except Google APIs via
#                      Private Google Access (private.googleapis.com VIP) and gatekeeper-egress :8081.
#   * egress subnet:   gatekeeper-egress VM inside the factory VPC.
# - edge VPC (egress_mode = "dual_homed" only): GCP requires every NIC of a VM to sit in a DIFFERENT
#   VPC, so the gatekeeper-egress VM's second NIC lives here with a static external IP and no inbound.
# ============================================================================================

resource "google_compute_network" "factory" {
  name                    = "${local.name}-vpc"
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "services" {
  name                     = "${local.name}-services"
  ip_cidr_range            = var.services_cidr
  region                   = var.region
  network                  = google_compute_network.factory.id
  private_ip_google_access = true
}

resource "google_compute_subnetwork" "agents" {
  name                     = "${local.name}-agents"
  ip_cidr_range            = var.agents_cidr
  region                   = var.region
  network                  = google_compute_network.factory.id
  private_ip_google_access = true
}

resource "google_compute_subnetwork" "egress" {
  name                     = "${local.name}-egress"
  ip_cidr_range            = var.egress_cidr
  region                   = var.region
  network                  = google_compute_network.factory.id
  private_ip_google_access = true
}

# ---- Google APIs over Private Google Access only (private.googleapis.com) ----------------------
resource "google_dns_managed_zone" "googleapis" {
  name       = "${local.name}-googleapis"
  dns_name   = "googleapis.com."
  visibility = "private"
  private_visibility_config {
    networks { network_url = google_compute_network.factory.id }
  }
  depends_on = [google_project_service.apis]
}

resource "google_dns_record_set" "googleapis_a" {
  managed_zone = google_dns_managed_zone.googleapis.name
  name         = "private.googleapis.com."
  type         = "A"
  ttl          = 300
  rrdatas      = ["199.36.153.8", "199.36.153.9", "199.36.153.10", "199.36.153.11"]
}

resource "google_dns_record_set" "googleapis_cname" {
  managed_zone = google_dns_managed_zone.googleapis.name
  name         = "*.googleapis.com."
  type         = "CNAME"
  ttl          = 300
  rrdatas      = ["private.googleapis.com."]
}

# Internal Cloud Run services (control plane, gatekeeper-ingress) are called at their run.app URLs. Resolving run.app
# to the private.googleapis.com VIP keeps those calls inside the VPC (so ingress=internal accepts them) and lets
# agents reach the control plane through their deny-all egress firewall, which only allows 199.36.153.8/30.
resource "google_dns_managed_zone" "run_app" {
  name       = "${local.name}-run-app"
  dns_name   = "run.app."
  visibility = "private"
  private_visibility_config {
    networks { network_url = google_compute_network.factory.id }
  }
  depends_on = [google_project_service.apis]
}

resource "google_dns_record_set" "run_app_a" {
  managed_zone = google_dns_managed_zone.run_app.name
  name         = "*.run.app."
  type         = "A"
  ttl          = 300
  rrdatas      = ["199.36.153.8", "199.36.153.9", "199.36.153.10", "199.36.153.11"]
}

# With a perimeter (perimeter.tf), agents reach only the restricted range, which refuses services outside the perimeter. The
# one Google API agent code needs is Cloud Storage, for its own memory. Other callers in this VPC keep the general range.
locals {
  agent_api_range = local.perimeter_on ? "199.36.153.4/30" : "199.36.153.8/30"
}

resource "google_dns_record_set" "storage_restricted" {
  count        = local.perimeter_on ? 1 : 0
  managed_zone = google_dns_managed_zone.googleapis.name
  name         = "storage.googleapis.com."
  type         = "A"
  ttl          = 300
  rrdatas      = ["199.36.153.4", "199.36.153.5", "199.36.153.6", "199.36.153.7"]
}

# Private service discovery for gatekeeper-egress so FACTORY_GATEKEEPER_EGRESS_URL matches `.internal` in the E1
# proxy-bypass list instead of being routed back through itself as a bare IP by Python urllib/HTTP clients.
resource "google_dns_managed_zone" "factory_internal" {
  name       = "${local.name}-internal"
  dns_name   = "factory.internal."
  visibility = "private"
  private_visibility_config {
    networks { network_url = google_compute_network.factory.id }
  }
  depends_on = [google_project_service.apis]
}

resource "google_dns_record_set" "gatekeeper_egress_internal_a" {
  managed_zone = google_dns_managed_zone.factory_internal.name
  name         = "gatekeeper-egress.factory.internal."
  type         = "A"
  ttl          = 60
  rrdatas      = [local.gw_internal_ip]
}

# ---- factory VPC firewall -----------------------------------------------------------------------
resource "google_compute_firewall" "gatekeeper_egress_in" {
  name          = "${local.name}-allow-gw-8081"
  network       = google_compute_network.factory.id
  direction     = "INGRESS"
  source_ranges = [var.services_cidr, var.agents_cidr]
  target_tags   = ["factory-gatekeeper-egress"]
  allow {
    protocol = "tcp"
    ports    = ["8081"]
  }
}

# An add-on (AS4) gets the same rules without the one for gatekeeper-egress: it reaches the factory API and its own data only.
resource "google_compute_firewall" "agents_allow_google_apis" {
  name               = "${local.name}-agents-allow-pga"
  network            = google_compute_network.factory.id
  direction          = "EGRESS"
  priority           = 1000
  target_tags        = ["factory-agent", "factory-addon"]
  destination_ranges = [local.agent_api_range]
  allow {
    protocol = "tcp"
    ports    = ["443"]
  }
}

resource "google_compute_firewall" "agents_allow_gatekeeper" {
  name               = "${local.name}-agents-allow-gw"
  network            = google_compute_network.factory.id
  direction          = "EGRESS"
  priority           = 1000
  target_tags        = ["factory-agent"]
  destination_ranges = [var.egress_cidr]
  allow {
    protocol = "tcp"
    ports    = ["8081"]
  }
}

resource "google_compute_firewall" "agents_deny_all_egress" {
  name               = "${local.name}-agents-deny-egress"
  network            = google_compute_network.factory.id
  direction          = "EGRESS"
  priority           = 65000
  target_tags        = ["factory-agent", "factory-addon"]
  destination_ranges = ["0.0.0.0/0"]
  deny { protocol = "all" }
}

# ---- egress_mode = "nat": Cloud NAT scoped ONLY to the gatekeeper-egress subnet ----------------
resource "google_compute_router" "egress" {
  count   = var.egress_mode == "nat" ? 1 : 0
  name    = "${local.name}-egress-router"
  region  = var.region
  network = google_compute_network.factory.id
}

resource "google_compute_router_nat" "egress" {
  count                              = var.egress_mode == "nat" ? 1 : 0
  name                               = "${local.name}-egress-nat"
  router                             = google_compute_router.egress[0].name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "LIST_OF_SUBNETWORKS"
  subnetwork {
    name                    = google_compute_subnetwork.egress.id
    source_ip_ranges_to_nat = ["ALL_IP_RANGES"]
  }
}

# ---- egress_mode = "dual_homed": edge VPC for the gatekeeper-egress second NIC -----------------
resource "google_compute_network" "edge" {
  count                   = var.egress_mode == "dual_homed" ? 1 : 0
  name                    = "${local.name}-edge-vpc"
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "edge" {
  count         = var.egress_mode == "dual_homed" ? 1 : 0
  name          = "${local.name}-edge"
  ip_cidr_range = var.edge_cidr
  region        = var.region
  network       = google_compute_network.edge[0].id
}

resource "google_compute_firewall" "edge_deny_ingress" {
  count         = var.egress_mode == "dual_homed" ? 1 : 0
  name          = "${local.name}-edge-deny-ingress"
  network       = google_compute_network.edge[0].id
  direction     = "INGRESS"
  priority      = 0
  source_ranges = ["0.0.0.0/0"]
  deny { protocol = "all" }
}

resource "google_compute_address" "gatekeeper_egress" {
  count        = var.egress_mode == "dual_homed" ? 1 : 0
  name         = "${local.name}-gw-egress-ip"
  region       = var.region
  address_type = "EXTERNAL"
}
