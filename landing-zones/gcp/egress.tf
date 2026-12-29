# ============================================================================================
# gatekeeper-egress — the factory's ONLY path to the internet (DESIGN: private-network, Dec 2026)
#
# Runs as a Container-Optimized OS VM (not Cloud Run) so it can own a fixed egress identity:
#   dual_homed (default): nic0 in the edge VPC with a static external IP and no inbound firewall;
#                         nic1 in the factory egress subnet (internal 8081 listener). GCP requires
#                         each NIC in a different VPC, hence the edge VPC.
#   nat (enterprise):     single NIC in the egress subnet; Cloud NAT scoped to that subnet only.
#   none:                 single NIC, no internet. Requires acknowledge_no_egress = true.
# ============================================================================================

locals {
  gw_internal_ip = cidrhost(var.egress_cidr, 10)
  gw_url         = "http://gatekeeper-egress.factory.internal:8081"
  gw_factory_gw  = cidrhost(var.egress_cidr, 1)
  # GCE startup-script runs on every boot via google-startup-scripts.service (unlike #cloud-config user-data, which is
  # once-per-instance and ignores in-place metadata updates on an existing COS VM).
  gw_startup_script = <<-STARTUP
    #!/bin/bash
    set -euo pipefail
    install -d -m 0700 /var/lib/factory

    cat <<'JSONENV' > /var/lib/factory/json.env
    FACTORY_GATEKEEPER_EGRESS_ROUTES=${jsonencode(var.gatekeeper_egress_routes)}
    FACTORY_MODEL_CATALOG=${jsonencode(var.model_catalog)}
    FACTORY_DEFAULT_MODEL=${jsonencode(var.default_model)}
    FACTORY_PRICES=${jsonencode(var.gatekeeper_egress_prices == "" ? "{}" : var.gatekeeper_egress_prices)}
    JSONENV
    chmod 0600 /var/lib/factory/json.env

    cat <<'STARTSH' > /var/lib/factory/start.sh
    #!/bin/bash
    set -euo pipefail
    %{if var.egress_mode == "dual_homed"}
    # COS multi-NIC VMs assign /32 on eth1 and default to strict rp_filter=1 and INPUT DROP.
    sysctl -w net.ipv4.conf.all.rp_filter=2 net.ipv4.conf.eth1.rp_filter=2 >/dev/null 2>&1 || true
    ip route replace ${local.gw_factory_gw}/32 dev eth1 scope link || true
    ip route replace ${var.vpc_supernet} via ${local.gw_factory_gw} dev eth1 onlink
    iptables -w -C INPUT -i eth1 -p tcp --dport 8081 -s ${var.vpc_supernet} -j ACCEPT 2>/dev/null || iptables -w -I INPUT -i eth1 -p tcp --dport 8081 -s ${var.vpc_supernet} -j ACCEPT
    %{else}
    iptables -w -C INPUT -p tcp --dport 8081 -s ${var.vpc_supernet} -j ACCEPT 2>/dev/null || iptables -w -I INPUT -p tcp --dport 8081 -s ${var.vpc_supernet} -j ACCEPT
    %{endif}
    TOKEN=$(curl -sf -H 'Metadata-Flavor: Google' http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token | sed -nE 's/.*"access_token":"([^"]+)".*/\1/p')
    umask 077
    : > /run/gw.env
    for s in FACTORY_GATEKEEPER_EGRESS_TOKEN; do
      v=$(curl -sf -H "Authorization: Bearer $TOKEN" "https://secretmanager.googleapis.com/v1/projects/${var.project_id}/secrets/${local.secrets_prefix}$s/versions/latest:access" | sed -nE 's/.*"data": *"([^"]+)".*/\1/p' | base64 -d)
      printf '%s=%s\n' "$s" "$v" >> /run/gw.env
    done
    HOME=/var/lib/factory docker-credential-gcr configure-docker --registries=${var.region}-docker.pkg.dev
    HOME=/var/lib/factory docker pull ${var.gatekeeper_egress_image}
    docker rm -f gatekeeper-egress 2>/dev/null || true
    HOME=/var/lib/factory exec docker run --name gatekeeper-egress --stop-timeout 35 --network host --env-file /run/gw.env \
      -e PORT=8081 -e FACTORY_URL=${local.control_plane_url} -e FACTORY_GCP_PROJECT=${var.project_id} -e FACTORY_GCP_REGION=${var.region} \
      -e FACTORY_SECRETS_GCP_PROJECT=${var.project_id} -e FACTORY_SECRETS_GCP_PREFIX=${local.secrets_prefix} \
      -e FACTORY_GATEKEEPER_EGRESS_HELD_SECRETS=${join(",", var.provider_secret_names)} \
      -e FACTORY_RUN_TOKEN_ALG=ES256 -e FACTORY_SHUTDOWN_GRACE_MS=20000 -e FACTORY_GATEKEEPER_PRIVATE_HOSTS=${join(",", var.gatekeeper_private_hosts)} \
      -e FACTORY_ENFORCE_DECLARED_ACTIONS=${var.enforce_declared_actions} \
      -e FACTORY_GATEKEEPER_ADDON_UPSTREAM=https://${local.name}-addon-{name}-${data.google_project.current.number}.${var.region}.run.app -e FACTORY_GATEKEEPER_ADDON_IDENTITY=google \
      -e FACTORY_GCP_BILLING_PROJECT=${var.gcp_billing_project} \
      -e FACTORY_TRACE_PROMPTS=${var.trace_prompts ? "on" : "off"} -e FACTORY_TRACE_DIR=/tmp/traces \
      -e FACTORY_GATEKEEPER_EGRESS_ROUTES -e FACTORY_MODEL_CATALOG -e FACTORY_DEFAULT_MODEL -e FACTORY_PRICES \
      ${var.gatekeeper_egress_image}
    STARTSH
    chmod 0700 /var/lib/factory/start.sh

    cat <<'UNIT' > /etc/systemd/system/gatekeeper-egress.service
    [Unit]
    Wants=network-online.target docker.service
    After=network-online.target docker.service
    [Service]
    EnvironmentFile=/var/lib/factory/json.env
    ExecStart=/bin/bash /var/lib/factory/start.sh
    Restart=always
    RestartSec=5
    # Calls in progress get 20 s to end, then the last ledger rows are written.
    TimeoutStopSec=40
    UNIT
    chmod 0644 /etc/systemd/system/gatekeeper-egress.service

    systemctl daemon-reload
    systemctl restart gatekeeper-egress.service
  STARTUP
}

resource "google_compute_address" "gatekeeper_egress_internal" {
  name         = "${local.name}-gw-internal-ip"
  region       = var.region
  subnetwork   = google_compute_subnetwork.egress.id
  address_type = "INTERNAL"
  address      = local.gw_internal_ip
}

resource "google_project_iam_member" "gw_logs" {
  for_each = toset(["roles/logging.logWriter", "roles/monitoring.metricWriter", "roles/artifactregistry.reader"])
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.gatekeeper_egress.email}"
}

resource "google_compute_instance" "gatekeeper_egress" {
  count          = local.images_ready ? 1 : 0
  name           = "${local.name}-gatekeeper-egress"
  zone           = local.gatekeeper_zone
  machine_type   = var.gatekeeper_egress_machine_type
  can_ip_forward = false
  tags           = ["factory-gatekeeper-egress"]

  boot_disk {
    initialize_params {
      image = "cos-cloud/cos-stable"
      size  = 20
    }
  }

  # nic0: edge VPC with static IP (dual_homed) — default route, internet egress, no inbound.
  dynamic "network_interface" {
    for_each = var.egress_mode == "dual_homed" ? [1] : []
    content {
      subnetwork = google_compute_subnetwork.edge[0].id
      access_config {
        nat_ip = google_compute_address.gatekeeper_egress[0].address
      }
    }
  }

  # factory egress subnet: nic1 when dual_homed, nic0 otherwise. Never an external IP.
  network_interface {
    subnetwork = google_compute_subnetwork.egress.id
    network_ip = google_compute_address.gatekeeper_egress_internal.address
  }

  service_account {
    email  = google_service_account.gatekeeper_egress.email
    scopes = ["cloud-platform"]
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  metadata = {
    startup-script         = local.gw_startup_script
    block-project-ssh-keys = "true"
    enable-oslogin         = "TRUE"
    google-logging-enabled = "true"
  }

  allow_stopping_for_update = true

  lifecycle {
    precondition {
      condition     = var.egress_mode != "none" || var.acknowledge_no_egress
      error_message = "egress_mode = \"none\" leaves agents and gatekeeper-egress with no internet path. Set acknowledge_no_egress = true to deploy it deliberately."
    }
  }

  depends_on = [google_project_iam_member.gw_logs, google_secret_manager_secret_iam_member.gw_runtime_secrets]
}

output "gatekeeper_egress_url" {
  value       = local.gw_url
  description = "Internal URL of gatekeeper-egress (factory VPC only)"
}

output "gatekeeper_egress_public_ip" {
  value       = var.egress_mode == "dual_homed" ? google_compute_address.gatekeeper_egress[0].address : (var.egress_mode == "nat" ? "cloud-nat (auto)" : "none")
  description = "The factory's single outbound internet identity"
}

data "google_compute_zones" "up" {
  region     = var.region
  status     = "UP"
  depends_on = [google_project_service.apis]
}

locals {
  gatekeeper_zone = var.zone_suffix != "" ? "${var.region}-${var.zone_suffix}" : sort(data.google_compute_zones.up.names)[0]
}
