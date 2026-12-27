# ============================================================================================
# Cloud Storage Buckets — Agent Factory GCP Landing Zone
# Equivalent to landing-zones/aws/storage.tf.
# ============================================================================================

# Mind bucket: agent working memory. Each agent SA is scoped to its own prefix.
resource "google_storage_bucket" "mind" {
  lifecycle {
    prevent_destroy = true
  }

  name                        = "${local.name}-mind-${var.project_id}"
  location                    = var.region
  force_destroy               = false
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  versioning {
    enabled = true
  }

  labels = {
    component   = "mind"
    environment = var.environment
  }
}

# Ledger WORM bucket: write-once ledger checkpoints.
# Retention policy enforces immutability after the retention period.
# Equivalent to AWS S3 object lock COMPLIANCE mode.
resource "google_storage_bucket" "ledger_worm" {
  lifecycle {
    prevent_destroy = true
  }

  name                        = "${local.name}-ledger-${var.project_id}"
  location                    = var.region
  force_destroy               = false
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  versioning {
    enabled = true
  }

  retention_policy {
    is_locked        = var.lock_ledger_retention # R1: the operator's explicit choice; once true it can never be undone.
    retention_period = var.ledger_retention_days * 24 * 3600
  }

  labels = {
    component   = "ledger"
    environment = var.environment
  }
}

# Control-plane durable state bucket (R1): mounted at /data on the Cloud Run Gen2 control-plane service.
# Object versioning provides automatic point-in-time recovery for registry, policies, approvals, systems, skills, and schedules.
resource "google_storage_bucket" "state" {
  lifecycle {
    prevent_destroy = true
  }

  name                        = "${local.name}-state-${var.project_id}"
  location                    = var.region
  force_destroy               = false
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  versioning {
    enabled = true
  }

  # The ledger lease is rewritten every few seconds; its old versions are worth nothing. Everything else keeps its versions.
  lifecycle_rule {
    action {
      type = "Delete"
    }
    condition {
      matches_prefix             = ["lease/"]
      days_since_noncurrent_time = 1
      with_state                 = "ARCHIVED"
    }
  }

  labels = {
    component   = "state"
    environment = var.environment
  }
}

# Versioned deployment configuration store bucket (SK3, R1): backs FACTORY_CONFIG_STORE_URI (GcsConfigBackend).
resource "google_storage_bucket" "config" {
  lifecycle {
    prevent_destroy = true
  }

  name                        = "${local.name}-config-${var.project_id}"
  location                    = var.region
  force_destroy               = false
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  versioning {
    enabled = true
  }

  labels = {
    component   = "config"
    environment = var.environment
  }
}

# Skill packages (A4, SK4), stored by hash. The builder and the skill checker may read this bucket and no other.
resource "google_storage_bucket" "skill_packages" {
  lifecycle {
    prevent_destroy = true
  }

  name                        = "${local.name}-skills-${var.project_id}"
  location                    = var.region
  force_destroy               = false
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  versioning {
    enabled = true
  }

  labels = {
    component   = "skill-packages"
    environment = var.environment
  }
}
