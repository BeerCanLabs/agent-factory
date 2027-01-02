# Epic #1282 Slice 3 / Demo 3: one GCP module, composable option variables.
# Starter / Standard / Enterprise runs below are preset combinations of those knobs, not Terraform code paths.
# Requires Terraform >= 1.11. Plan-only tests with a mocked Google provider: no credentials, no live GCP.
# Run: terraform init -backend=false && terraform test

mock_provider "google" {
  mock_data "google_project" {
    defaults = {
      number = "123456789012"
    }
  }
  mock_data "google_compute_zones" {
    defaults = {
      names = ["us-central1-a", "us-central1-b", "us-central1-c"]
    }
  }
}

variables {
  project_id                = "example-factory"
  agent_identity_project_id = "example-factory-agents"
  ingress_mode             = "cidrs"
  ingress_cidrs            = ["192.0.2.0/24"]
  auth_hostname            = "auth.example.com"
  api_hostname             = "api.example.com"
  console_hostname         = "factory.example.com"
  enable_console           = true
  control_plane_image      = "us-central1-docker.pkg.dev/example-factory/factory-prod-platform/control-plane@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  gatekeeper_ingress_image = "us-central1-docker.pkg.dev/example-factory/factory-prod-platform/gatekeeper-ingress@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  gatekeeper_egress_image  = "us-central1-docker.pkg.dev/example-factory/factory-prod-platform/gatekeeper-egress@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  console_image            = "us-central1-docker.pkg.dev/example-factory/factory-prod-platform/console@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
}

# No-tier: calling the root module with today's defaults plans the current front door and no tunnel.
run "no_tier_defaults" {
  command = plan

  assert {
    condition     = var.enable_load_balancer == true && var.enable_cloud_armor == true && var.console_min_instances == 1 && var.ingress_cpu_idle == false && var.enable_cloudflare_tunnel == false && var.cloudflare_tunnel_token_secret_name == "" && var.egress_mode == "dual_homed" && var.gatekeeper_egress_machine_type == "e2-small" && var.ledger_retention_days == 365
    error_message = "no-tier defaults must keep LB, Armor, warm console, always-allocated ingress CPU, dual_homed e2-small, tunnel off, 365-day ledger retention"
  }
  assert {
    condition     = length(google_compute_global_address.front_door) == 1 && length(google_compute_security_policy.front_door) == 1
    error_message = "no-tier default plans the external load balancer and Cloud Armor"
  }
  assert {
    condition     = google_cloud_run_v2_service.console[0].template[0].scaling[0].min_instance_count == 1
    error_message = "no-tier default keeps the console warm"
  }
  assert {
    condition     = length(google_compute_router_nat.egress) == 0 && google_compute_instance.gatekeeper_egress[0].machine_type == "e2-small"
    error_message = "no-tier default is dual_homed with an e2-small gatekeeper-egress VM"
  }
  assert {
    condition     = length(google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers) == 1
    error_message = "no-tier default does not add the cloudflared sidecar"
  }
  assert {
    condition     = google_logging_project_bucket_config.default.retention_days == 30
    error_message = "no-tier default keeps 30-day Cloud Logging retention"
  }
  assert {
    condition     = google_storage_bucket.ledger_worm.retention_policy[0].retention_period == 365 * 24 * 3600
    error_message = "no-tier default keeps 365-day ledger retention"
  }
}

run "starter" {
  command = plan

  variables {
    enable_load_balancer             = false
    enable_cloud_armor               = false
    console_min_instances            = 1
    ingress_cpu_idle                 = true
    egress_mode                      = "dual_homed"
    gatekeeper_egress_machine_type   = "e2-small"
    enable_cloudflare_tunnel         = false
  }

  assert {
    condition     = length(google_compute_global_address.front_door) == 0 && length(google_compute_security_policy.front_door) == 0 && length(google_compute_backend_service.control_plane) == 0
    error_message = "Starter plans no Cloud Load Balancing and no Cloud Armor"
  }
  assert {
    condition     = google_cloud_run_v2_service.console[0].template[0].scaling[0].min_instance_count == 1
    error_message = "Starter keeps a warm console"
  }
  assert {
    condition     = google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers[0].resources[0].cpu_idle == true
    error_message = "Starter uses request-only ingress CPU"
  }
  assert {
    condition     = google_cloud_run_v2_service.control_plane[0].template[0].scaling[0].min_instance_count == 1 && google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].scaling[0].min_instance_count == 1
    error_message = "Starter keeps Cloud Run services warm"
  }
  assert {
    condition     = var.egress_mode == "dual_homed" && google_compute_instance.gatekeeper_egress[0].machine_type == "e2-small" && length(google_compute_router_nat.egress) == 0
    error_message = "Starter uses dual_homed e2-small egress and no Cloud NAT"
  }
}

run "starter_cloudflare" {
  command = plan

  variables {
    enable_load_balancer                  = false
    enable_cloud_armor                    = false
    console_min_instances                 = 1
    ingress_cpu_idle                      = true
    egress_mode                           = "dual_homed"
    gatekeeper_egress_machine_type        = "e2-small"
    enable_cloudflare_tunnel              = true
    cloudflare_tunnel_token_secret_name   = "factory-prod-CLOUDFLARE_TUNNEL_TOKEN"
  }

  assert {
    condition     = length(google_compute_global_address.front_door) == 0 && length(google_compute_security_policy.front_door) == 0
    error_message = "Starter with Cloudflare Free still has no load balancer to remove"
  }
  assert {
    condition     = length(google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers) == 2 && google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers[1].name == "cloudflared"
    error_message = "Starter with Cloudflare Free runs cloudflared as a sidecar on gatekeeper-ingress"
  }
  assert {
    condition     = google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers[1].env[0].value_source[0].secret_key_ref[0].secret == "factory-prod-CLOUDFLARE_TUNNEL_TOKEN"
    error_message = "cloudflared reads the tunnel token from Secret Manager, never from tfvars"
  }
  assert {
    condition     = output.cloudflare_tunnel_token_secret_name == "factory-prod-CLOUDFLARE_TUNNEL_TOKEN" && output.load_balancer_ip == "" && length(output.dns_records) == 0
    error_message = "Starter with Cloudflare Free exposes the Secret Manager name and no load-balancer DNS records"
  }
  assert {
    condition     = length(google_cloud_run_v2_service.control_plane) == 1 && length(google_cloud_run_v2_service.console) == 1 && length(google_cloud_run_v2_service.gatekeeper_ingress) == 1
    error_message = "Starter with Cloudflare Free still plans Cloud Run services whose URLs a later live apply can verify"
  }
}

# Same Starter + Cloudflare Free shape a later live apply can use in us-east1 with Cloud DNS.
# Example project, zone and hosts only: this slice does not apply.
run "starter_cloudflare_us_east1" {
  command = plan

  override_data {
    target          = data.google_compute_zones.up
    override_during = plan
    values = {
      names = ["us-east1-b", "us-east1-c", "us-east1-d"]
    }
  }

  variables {
    project_id                          = "example-factory"
    region                              = "us-east1"
    zone_suffix                         = "b"
    environment                         = "test"
    base_domain                         = "gcp.example.com"
    auth_hostname                       = "auth.gcp.example.com"
    api_hostname                        = "api.gcp.example.com"
    console_hostname                    = "factory.gcp.example.com"
    dns_provider                        = "cloud_dns"
    dns_managed_zone                    = "gcp-example-com"
    ingress_mode                        = "cloudflare"
    ingress_cidrs                       = ["192.0.2.0/24"]
    enable_load_balancer                = false
    enable_cloud_armor                  = false
    console_min_instances               = 1
    ingress_cpu_idle                    = true
    egress_mode                         = "dual_homed"
    gatekeeper_egress_machine_type      = "e2-small"
    enable_cloudflare_tunnel            = true
    cloudflare_tunnel_token_secret_name = "factory-test-CLOUDFLARE_TUNNEL_TOKEN"
  }

  assert {
    condition     = google_compute_instance.gatekeeper_egress[0].zone == "us-east1-b" && google_compute_instance.gatekeeper_egress[0].machine_type == "e2-small"
    error_message = "us-east1 Starter places the e2-small gatekeeper-egress VM in the region's first UP zone"
  }
  assert {
    condition     = length(google_compute_global_address.front_door) == 0 && length(google_dns_record_set.front_door_a) == 0
    error_message = "Starter with Cloudflare Free in us-east1 creates no load balancer and no Cloud DNS A records to an LB"
  }
  assert {
    condition     = length(google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers) == 2 && output.cloudflare_tunnel_token_secret_name == "factory-test-CLOUDFLARE_TUNNEL_TOKEN"
    error_message = "us-east1 Starter with Cloudflare Free runs the sidecar and exports the Secret Manager name"
  }
  assert {
    condition     = google_cloud_run_v2_service.control_plane[0].ingress == "INGRESS_TRAFFIC_INTERNAL_ONLY" && google_cloud_run_v2_service.gatekeeper_ingress[0].ingress == "INGRESS_TRAFFIC_INTERNAL_ONLY"
    error_message = "Starter with Cloudflare Free keeps Cloud Run origins internal; the tunnel is the public door"
  }
}

run "standard" {
  command = plan

  variables {
    enable_load_balancer           = true
    enable_cloud_armor             = true
    console_min_instances          = 0
    ingress_cpu_idle               = true
    egress_mode                    = "dual_homed"
    gatekeeper_egress_machine_type = "e2-small"
    enable_cloudflare_tunnel       = false
  }

  assert {
    condition     = length(google_compute_global_address.front_door) == 1 && length(google_compute_security_policy.front_door) == 1
    error_message = "Standard plans Cloud Load Balancing and Cloud Armor"
  }
  assert {
    condition     = google_cloud_run_v2_service.console[0].template[0].scaling[0].min_instance_count == 0
    error_message = "Standard turns the always-warm console off"
  }
  assert {
    condition     = google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers[0].resources[0].cpu_idle == true
    error_message = "Standard uses request-only ingress CPU"
  }
  assert {
    condition     = var.egress_mode == "dual_homed" && length(google_compute_router_nat.egress) == 0
    error_message = "Standard keeps dual_homed egress and no Cloud NAT"
  }
}

run "standard_cloudflare" {
  command = plan

  variables {
    enable_load_balancer                = false
    enable_cloud_armor                  = false
    console_min_instances               = 0
    ingress_cpu_idle                    = true
    egress_mode                         = "dual_homed"
    enable_cloudflare_tunnel            = true
    cloudflare_tunnel_token_secret_name = "factory-prod-CLOUDFLARE_TUNNEL_TOKEN"
  }

  assert {
    condition     = length(google_compute_global_address.front_door) == 0 && length(google_compute_security_policy.front_door) == 0
    error_message = "Standard with Cloudflare Free turns Cloud Load Balancing and Cloud Armor off"
  }
  assert {
    condition     = length(google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers) == 2 && google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers[1].name == "cloudflared"
    error_message = "Standard with Cloudflare Free runs the cloudflared sidecar"
  }
}

run "enterprise" {
  command = plan

  variables {
    enable_load_balancer           = true
    enable_cloud_armor             = true
    console_min_instances          = 1
    ingress_cpu_idle               = false
    egress_mode                    = "nat"
    gatekeeper_egress_machine_type = "e2-medium"
    ledger_retention_days          = 730
    log_retention_days             = 365
    enable_cloudflare_tunnel       = false
  }

  assert {
    condition     = length(google_compute_router_nat.egress) == 1 && google_compute_instance.gatekeeper_egress[0].machine_type == "e2-medium"
    error_message = "Enterprise plans Cloud NAT and an e2-medium gatekeeper-egress VM"
  }
  assert {
    condition     = google_cloud_run_v2_service.console[0].template[0].scaling[0].min_instance_count == 1
    error_message = "Enterprise keeps a warm console"
  }
  assert {
    condition     = google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers[0].resources[0].cpu_idle == false
    error_message = "Enterprise uses always-allocated ingress CPU"
  }
  assert {
    condition     = length(google_compute_global_address.front_door) == 1 && length(google_compute_security_policy.front_door) == 1
    error_message = "Enterprise keeps Cloud Load Balancing and Cloud Armor"
  }
  assert {
    condition     = google_storage_bucket.ledger_worm.retention_policy[0].retention_period == 730 * 24 * 3600 && google_logging_project_bucket_config.default.retention_days == 365
    error_message = "Enterprise lengthens ledger and Cloud Logging retention"
  }
}

run "enterprise_cloudflare" {
  command = plan

  variables {
    enable_load_balancer                = true
    enable_cloud_armor                  = true
    console_min_instances               = 1
    ingress_cpu_idle                    = false
    egress_mode                         = "nat"
    gatekeeper_egress_machine_type      = "e2-medium"
    ledger_retention_days               = 730
    log_retention_days                  = 365
    enable_cloudflare_tunnel            = true
    cloudflare_tunnel_token_secret_name = "factory-prod-CLOUDFLARE_TUNNEL_TOKEN"
  }

  assert {
    condition     = length(google_compute_global_address.front_door) == 1 && length(google_compute_security_policy.front_door) == 1
    error_message = "Enterprise with Cloudflare Free keeps Cloud Load Balancing and Cloud Armor"
  }
  assert {
    condition     = length(google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers) == 2 && google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers[1].name == "cloudflared"
    error_message = "Enterprise with Cloudflare Free still adds the cloudflared sidecar"
  }
}

# Cloud-native WAF is optional on the small-VM / dual-homed / warm-console combination.
run "small_dual_homed_with_cloud_armor" {
  command = plan

  variables {
    enable_load_balancer           = true
    enable_cloud_armor             = true
    console_min_instances          = 1
    ingress_cpu_idle               = true
    egress_mode                    = "dual_homed"
    gatekeeper_egress_machine_type = "e2-small"
    enable_cloudflare_tunnel       = false
  }

  assert {
    condition     = length(google_compute_global_address.front_door) == 1 && length(google_compute_security_policy.front_door) == 1
    error_message = "Cloud Armor and the load balancer can be enabled with the small dual-homed VM"
  }
  assert {
    condition     = google_compute_instance.gatekeeper_egress[0].machine_type == "e2-small" && length(google_compute_router_nat.egress) == 0
    error_message = "Cloud-native WAF does not force NAT or a larger gatekeeper-egress VM"
  }
}

# Cloudflare WAF is optional on the NAT / larger-VM combination without dropping Cloud Armor.
run "nat_medium_with_cloudflare_and_armor" {
  command = plan

  variables {
    enable_load_balancer                = true
    enable_cloud_armor                  = true
    console_min_instances               = 1
    ingress_cpu_idle                    = false
    egress_mode                         = "nat"
    gatekeeper_egress_machine_type      = "e2-medium"
    enable_cloudflare_tunnel            = true
    cloudflare_tunnel_token_secret_name = "factory-prod-CLOUDFLARE_TUNNEL_TOKEN"
  }

  assert {
    condition     = length(google_compute_security_policy.front_door) == 1 && length(google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers) == 2
    error_message = "Cloudflare tunnel and Cloud Armor can both be on"
  }
}

# Cloudflare WAF is optional on the console-scales-to-zero combination with the load balancer left on.
run "console_idle_with_cloudflare_and_lb" {
  command = plan

  variables {
    enable_load_balancer                = true
    enable_cloud_armor                  = false
    console_min_instances               = 0
    ingress_cpu_idle                    = true
    egress_mode                         = "dual_homed"
    enable_cloudflare_tunnel            = true
    cloudflare_tunnel_token_secret_name = "factory-prod-CLOUDFLARE_TUNNEL_TOKEN"
  }

  assert {
    condition     = length(google_compute_global_address.front_door) == 1 && length(google_compute_security_policy.front_door) == 0
    error_message = "Cloudflare tunnel can run with the load balancer on and Cloud Armor off"
  }
  assert {
    condition     = length(google_cloud_run_v2_service.gatekeeper_ingress[0].template[0].containers) == 2
    error_message = "Cloudflare tunnel sidecar is planned whenever enable_cloudflare_tunnel is true"
  }
}
