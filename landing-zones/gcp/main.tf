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
  for_each = toset(concat(var.perimeter != null ? ["accesscontextmanager.googleapis.com"] : [], [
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
  ]))
  service            = each.value
  disable_on_destroy = false
}

locals {
  name          = "factory-${var.environment}"
  auth_hostname = var.auth_hostname != "" ? var.auth_hostname : (var.base_domain != "" ? "auth.${var.base_domain}" : "")
  api_hostname  = var.api_hostname != "" ? var.api_hostname : (var.base_domain != "" ? "api.${var.base_domain}" : "")
  # Cloud-native WAF attaches only when both the load balancer and Cloud Armor knobs are on.
  armor_enabled = var.enable_cloud_armor && var.enable_load_balancer
  # LB on: internal + Cloud Load Balancing. LB off and tunnel on: origin stays internal.
  # LB off and tunnel off: callers use the Cloud Run service URL.
  run_ingress = var.enable_load_balancer ? "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" : (
    var.enable_cloudflare_tunnel ? "INGRESS_TRAFFIC_INTERNAL_ONLY" : "INGRESS_TRAFFIC_ALL"
  )
}

# Cloud Logging keeps this project's logs for as long as the tier says.
resource "google_logging_project_bucket_config" "default" {
  project        = var.project_id
  location       = "global"
  bucket_id      = "_Default"
  retention_days = var.log_retention_days
  depends_on     = [google_project_service.apis]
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
