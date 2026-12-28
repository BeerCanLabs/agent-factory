resource "aws_s3_bucket" "mind" {
  bucket        = "agent-factory-mind-${var.environment}-${random_id.suffix.hex}"
  force_destroy = false
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "mind" {
  bucket                  = aws_s3_bucket.mind.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "mind" {
  bucket = aws_s3_bucket.mind.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "mind" {
  bucket = aws_s3_bucket.mind.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# R1 (GAP-485): a replaced or deleted version of an agent's memory is kept for 90 days, and the newest 10 of each file always.
# The current version is never touched.
resource "aws_s3_bucket_lifecycle_configuration" "mind" {
  bucket = aws_s3_bucket.mind.id
  rule {
    id     = "old-memory-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days           = 90
      newer_noncurrent_versions = 10
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
  depends_on = [aws_s3_bucket_versioning.mind]
}

# Write-once ledger copy. COMPLIANCE-mode Object Lock: no principal, including root, can delete or
# overwrite a checkpoint before its retention date. This bucket cannot be destroyed while locked.
resource "aws_s3_bucket" "ledger_worm" {
  bucket              = "agent-factory-ledger-${var.environment}-${random_id.suffix.hex}"
  object_lock_enabled = true
  force_destroy       = false
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "ledger_worm" {
  bucket = aws_s3_bucket.ledger_worm.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_object_lock_configuration" "ledger_worm" {
  bucket = aws_s3_bucket.ledger_worm.id
  rule {
    default_retention {
      mode = "COMPLIANCE"
      days = var.ledger_retention_days
    }
  }
  depends_on = [aws_s3_bucket_versioning.ledger_worm]
}

resource "aws_s3_bucket_public_access_block" "ledger_worm" {
  bucket                  = aws_s3_bucket.ledger_worm.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "ledger_worm" {
  bucket = aws_s3_bucket.ledger_worm.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# §6.14 SK3, §6.13 R1: each agent's deployment configuration (source, adopted skills, policy), one immutable object per
# version. Bucket versioning gives point-in-time restore of anything overwritten or deleted, and non-current versions
# are kept for config_noncurrent_retention_days (at least 90) before they expire.
resource "aws_s3_bucket" "config" {
  bucket        = "agent-factory-config-${var.environment}-${random_id.suffix.hex}"
  force_destroy = false
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "config" {
  bucket = aws_s3_bucket.config.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_public_access_block" "config" {
  bucket                  = aws_s3_bucket.config.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "config" {
  bucket = aws_s3_bucket.config.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "config" {
  bucket = aws_s3_bucket.config.id
  rule {
    id     = "keep-noncurrent-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = var.config_noncurrent_retention_days
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
  depends_on = [aws_s3_bucket_versioning.config]
}

# §6.14 SK1, A21: skill package store: uploaded self-contained packages (.tar.gz), content-addressed by SHA-256.
resource "aws_s3_bucket" "skill_packages" {
  bucket        = "agent-factory-packages-${var.environment}-${random_id.suffix.hex}"
  force_destroy = false
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "skill_packages" {
  bucket = aws_s3_bucket.skill_packages.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_public_access_block" "skill_packages" {
  bucket                  = aws_s3_bucket.skill_packages.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "skill_packages" {
  bucket = aws_s3_bucket.skill_packages.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# §6.15, issue #457: AWS Data Exports land here. The accountant reads exports/ only.
# Dale creates the export in Billing; this bucket does not call the billing API.
# SSE-S3 so the accountant needs no kms:Decrypt. ACLs stay off; the bucket owner owns delivered objects.
resource "aws_s3_bucket" "data_exports" {
  bucket        = "agent-factory-data-exports-${var.environment}-${random_id.suffix.hex}"
  force_destroy = false
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "data_exports" {
  bucket = aws_s3_bucket.data_exports.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_public_access_block" "data_exports" {
  bucket                  = aws_s3_bucket.data_exports.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "data_exports" {
  bucket = aws_s3_bucket.data_exports.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "data_exports" {
  bucket = aws_s3_bucket.data_exports.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "data_exports" {
  bucket = aws_s3_bucket.data_exports.id
  rule {
    id     = "abort-incomplete-multipart"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

# The statement AWS requires before a Data Export can be created. PutObject only, from this account's exports.
# https://docs.aws.amazon.com/cur/latest/userguide/dataexports-s3-bucket.html
resource "aws_s3_bucket_policy" "data_exports" {
  bucket = aws_s3_bucket.data_exports.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "EnableAWSDataExportsToWriteToS3"
        Effect    = "Allow"
        Principal = { Service = "bcm-data-exports.amazonaws.com" }
        Action    = ["s3:PutObject"]
        Resource  = "${aws_s3_bucket.data_exports.arn}/*"
        Condition = {
          ArnLike      = { "aws:SourceArn" = "arn:aws:bcm-data-exports:us-east-1:${var.account_id}:export/*" }
          StringEquals = { "aws:SourceAccount" = var.account_id }
        }
      }
    ]
  })
  depends_on = [aws_s3_bucket_public_access_block.data_exports]
}

# Hot ledger + runs + policies + approvals. One writer (control plane desired_count = 1).
resource "aws_efs_file_system" "ledger" {
  encrypted = true
  tags      = { Name = "${local.name}-ledger" }
  lifecycle {
    prevent_destroy = true
  }
}

# §6.13 R1: everything only the factory holds (agent registrations, policies, approvals, schedules, runs) is backed up.
# EFS automatic backups: daily, 35-day retention, in the account's default EFS backup vault, restorable to a new file
# system or to a directory on this one.
resource "aws_efs_backup_policy" "ledger" {
  file_system_id = aws_efs_file_system.ledger.id
  backup_policy {
    status = "ENABLED"
  }
}

resource "aws_efs_mount_target" "ledger" {
  count           = var.az_count
  file_system_id  = aws_efs_file_system.ledger.id
  subnet_id       = local.service_subnet_ids[count.index]
  security_groups = [aws_security_group.efs.id]
}

# The control plane image runs as uid 1000; the access point pins ownership so it can write.
resource "aws_efs_access_point" "ledger" {
  file_system_id = aws_efs_file_system.ledger.id
  posix_user {
    uid = 1000
    gid = 1000
  }
  root_directory {
    path = "/factory"
    creation_info {
      owner_uid   = 1000
      owner_gid   = 1000
      permissions = "0750"
    }
  }
}

# P3 (GAP-481): the ledger is mounted by the control plane only, encrypted, through its access point. An in-place restore
# needs a root mount: STATEFUL_RESOURCES.md, "Restore", says how to lift this policy for it.
resource "aws_efs_file_system_policy" "ledger" {
  file_system_id = aws_efs_file_system.ledger.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "ControlPlaneThroughItsAccessPoint"
        Effect    = "Allow"
        Principal = { AWS = aws_iam_role.control_plane.arn }
        Action    = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
        Resource  = aws_efs_file_system.ledger.arn
        Condition = { StringEquals = { "elasticfilesystem:AccessPointArn" = aws_efs_access_point.ledger.arn } }
      },
      {
        Sid       = "EncryptedOnly"
        Effect    = "Deny"
        Principal = { AWS = "*" }
        Action    = ["elasticfilesystem:Client*"]
        Resource  = aws_efs_file_system.ledger.arn
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "AccessPointOnly"
        Effect    = "Deny"
        Principal = { AWS = "*" }
        Action    = ["elasticfilesystem:Client*"]
        Resource  = aws_efs_file_system.ledger.arn
        Condition = { StringNotEquals = { "elasticfilesystem:AccessPointArn" = aws_efs_access_point.ledger.arn } }
      },
    ]
  })
}

# "agent-runtime" (factory-agent-runtime, the shared agent runtime's registry, CF6/RT1) is created in every deployment, whether
# or not shared_runtime_image is set; var.agents refuses the key "runtime" so no agent shares it.
# "console" and "otel-collector" are the private copies of the console image and the ADOT sidecar: the tasks have no route
# to the internet, so the installer mirrors those images here by digest before an apply (packages/installer/src/mirror.mjs).
# An older deployment that made factory-console by hand has it imported into this state by the installer first.
resource "aws_ecr_repository" "repo" {
  for_each             = toset(concat(["control-plane", "gatekeeper-ingress", "gatekeeper-egress", "garrison", "agent-runtime", "console", "otel-collector"], [for id in keys(var.agents) : "agent-${id}"]))
  name                 = "factory-${each.key}"
  # Immutable: the runtime is tagged by its commit, so a tag must never point at a second image.
  image_tag_mutability = each.key == "agent-runtime" ? "IMMUTABLE" : "MUTABLE"
  # Platform images are rebuilt from their commit SHA, so a repository removed from this set is deleted with its
  # images instead of blocking the apply (a service rename replaces its repository, TSK-046).
  force_delete = true
  image_scanning_configuration {
    scan_on_push = true
  }
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_cloudwatch_log_group" "factory" {
  name              = "/ecs/${local.name}"
  retention_in_days = 30
}

# Enterprise event bus: run outcomes and blocks, budget alerts, crashes, approval requests.
resource "aws_cloudwatch_event_bus" "factory" {
  name = local.name
}

# L4: a tag is written once and never moved. Needs a control plane that reuses a published tag instead of pushing it again
# (TSK-640); an older one fails when it rebuilds an existing tag.
resource "aws_ecr_repository" "dynamic_agents" {
  name                 = "factory-dynamic-agents"
  image_tag_mutability = "IMMUTABLE"
  force_delete         = true
  image_scanning_configuration {
    scan_on_push = true
  }
  lifecycle {
    prevent_destroy = true
  }
}

# GAP-485: an agent image that can still be deployed has its tag, because no build can move a published tag (IMMUTABLE
# above), so an image without one is a leftover of an unfinished push. Never by count or age of a tagged image: a deployed agent may be old. Only this repository: the platform's own
# images are deployed by digest and carry no tag (packages/installer/src/mirror.mjs), so the same rule there would delete
# images that are running.
resource "aws_ecr_lifecycle_policy" "dynamic_agents" {
  repository = aws_ecr_repository.dynamic_agents.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Images without a tag, 14 days after they were pushed"
      selection    = { tagStatus = "untagged", countType = "sinceImagePushed", countUnit = "days", countNumber = 14 }
      action       = { type = "expire" }
    }]
  })
}
