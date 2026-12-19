terraform {
  required_version = ">= 1.5.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 5.0"
    }
  }
  # Partial config: pass bucket/prefix via -backend-config at init time.
  backend "gcs" {}
}

provider "google" {
  project = var.project_id
  region  = var.region
}

# Enable required GCP APIs
resource "google_project_service" "apis" {
  for_each = toset([
    "run.googleapis.com",
    "cloudbuild.googleapis.com",
    "artifactregistry.googleapis.com",
    "secretmanager.googleapis.com",
    "storage.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "logging.googleapis.com",
    "compute.googleapis.com",
    "vpcaccess.googleapis.com",
    "bigquery.googleapis.com",
    "pubsub.googleapis.com",
    "aiplatform.googleapis.com",
    "dns.googleapis.com",
    "certificatemanager.googleapis.com",
  ])
  service            = each.value
  disable_on_destroy = false
}

locals {
  name          = "factory-${var.environment}"
  auth_hostname = var.auth_hostname != "" ? var.auth_hostname : (var.base_domain != "" ? "auth.${var.base_domain}" : "")
  api_hostname  = var.api_hostname != "" ? var.api_hostname : (var.base_domain != "" ? "api.${var.base_domain}" : "")
  # Cloud Armor attaches only when the load balancer is on. Defaults keep today's always-on policy.
  armor_enabled = var.enable_cloud_armor && var.enable_load_balancer
  # Default (LB on): internal + Cloud Load Balancing, as today. Starter with no tunnel: callers use the
  # Cloud Run service URL. Starter/Standard with the Cloudflare tunnel: origin stays internal; the
  # cloudflared sidecar on gatekeeper-ingress is the public door.
  run_ingress = var.enable_load_balancer ? "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" : (
    var.enable_cloudflare_tunnel ? "INGRESS_TRAFFIC_INTERNAL_ONLY" : "INGRESS_TRAFFIC_ALL"
  )
}

# Inspector event bus topic (pubsub:<topic> in FACTORY_EVENT_BUS)
resource "google_pubsub_topic" "events" {
  name       = "${local.name}-events"
  depends_on = [google_project_service.apis]

  labels = {
    component   = "inspector"
    environment = var.environment
  }
}

# Accountant BigQuery dataset for Cloud Billing Export (§6.15)
resource "google_bigquery_dataset" "billing_export" {
  dataset_id  = "factory_${var.environment}_billing_export"
  location    = "US"
  description = "Agent Factory GCP Cloud Billing Export dataset read by the Accountant"
  depends_on  = [google_project_service.apis]

  labels = {
    component   = "accountant"
    environment = var.environment
  }
}
