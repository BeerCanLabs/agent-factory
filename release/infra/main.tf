# Release infrastructure for the factory (agent-factory #864): public image repositories on Amazon ECR Public, a
# private bucket for build artifacts, and two CodeBuild projects: `factory-release` builds (release/buildspec.yml) and
# `factory-release-sign` signs and publishes (release/sign-buildspec.yml). Only the second can read the signing key (BR3).
# Operated by a human or a release agent with their own AWS credentials; it is not part of an adopter's landing zone.
# No account id, alias, connection arn or secret is written here: all of them come in as variables (release/infra/README.md).
terraform {
  required_version = ">= 1.10"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 5.80" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
  # Partial configuration: terraform init -backend-config="bucket=..." -backend-config="key=release/terraform.tfstate" -backend-config="region=us-east-1"
  backend "s3" {
    use_lockfile = true
    encrypt      = true
  }
}

# ECR Public exists only in us-east-1, and so does the control plane's reference deployment.
provider "aws" {
  region = "us-east-1"
}

locals {
  # Key: repository name. Value: the release manifest field it fills (release/build-images.sh).
  repositories = {
    "factory-control-plane"      = "control_plane_image"
    "factory-gatekeeper-egress"  = "gatekeeper_egress_image"
    "factory-gatekeeper-ingress" = "gatekeeper_ingress_image"
    "factory-console"            = "console_image"
    "factory-agent-runtime"      = "shared_runtime_image"
  }
  project      = "factory-release"
  sign_project = "factory-release-sign"
}

data "aws_secretsmanager_secret" "signing_key" {
  name = var.signing_key_secret_name
}

resource "aws_ecrpublic_repository" "image" {
  for_each        = local.repositories
  repository_name = each.key
  catalog_data {
    about_text        = "Agent Factory ${each.value}. Signed releases: https://github.com/BeerCanLabs/agent-factory/releases"
    operating_systems = ["Linux"]
    architectures     = ["x86-64"]
  }
}

resource "random_id" "artifacts" {
  byte_length = 4
}

resource "aws_s3_bucket" "artifacts" {
  bucket = "factory-release-artifacts-${random_id.artifacts.hex}"
}

resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket                  = aws_s3_bucket.artifacts.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule {
    id     = "expire-build-output"
    status = "Enabled"
    filter {}
    expiration { days = 30 }
  }
}

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["codebuild.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "release" {
  name               = local.project
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

data "aws_iam_policy_document" "release" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:us-east-1:*:log-group:/aws/codebuild/${local.project}", "arn:aws:logs:us-east-1:*:log-group:/aws/codebuild/${local.project}:*"]
  }
  statement {
    sid       = "EcrPublicToken"
    actions   = ["ecr-public:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    sid       = "EcrPublicBearer"
    actions   = ["sts:GetServiceBearerToken"]
    resources = ["*"] # the token can only be used with ECR Public here; sts:AWSServiceName does not evaluate for this call
  }
  statement {
    sid = "EcrPublicPushToTheFactoryRepositories"
    actions = [
      "ecr-public:BatchCheckLayerAvailability", "ecr-public:InitiateLayerUpload", "ecr-public:UploadLayerPart",
      "ecr-public:CompleteLayerUpload", "ecr-public:PutImage", "ecr-public:DescribeImages",
    ]
    resources = [for r in aws_ecrpublic_repository.image : r.arn]
  }
  statement {
    sid       = "ArtifactsBucket"
    actions   = ["s3:GetBucketAcl", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.artifacts.arn]
  }
  statement {
    sid       = "StoreUnsignedOutput"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.artifacts.arn}/releases/*"]
  }
  statement {
    sid       = "SourceConnection"
    actions   = ["codeconnections:GetConnection", "codeconnections:GetConnectionToken", "codeconnections:UseConnection"]
    resources = [var.github_connection_arn]
  }
}

resource "aws_iam_role_policy" "release" {
  name   = local.project
  role   = aws_iam_role.release.id
  policy = data.aws_iam_policy_document.release.json
}

resource "aws_codebuild_project" "release" {
  name          = local.project
  description   = "Builds the factory release: public images by digest and CLI packages (#864). Holds no signing key."
  service_role  = aws_iam_role.release.arn
  build_timeout = 60

  source {
    type            = "GITHUB"
    location        = "https://github.com/${var.repository}.git"
    git_clone_depth = 1
    buildspec       = "release/buildspec.yml"
    auth {
      type     = "CODECONNECTIONS"
      resource = var.github_connection_arn
    }
  }

  environment {
    type                        = "LINUX_CONTAINER"
    image                       = "aws/codebuild/standard:7.0"
    compute_type                = "BUILD_GENERAL1_LARGE"
    privileged_mode             = true # Docker builds the images
    image_pull_credentials_type = "CODEBUILD"
    environment_variable {
      name  = "REPO"
      value = var.repository
    }
    environment_variable {
      name  = "REGISTRY"
      value = "public.ecr.aws/${var.registry_alias}"
    }
    environment_variable {
      name  = "RELEASE_VERSION"
      value = var.default_release_version
    }
  }

  artifacts {
    type                = "S3"
    location            = aws_s3_bucket.artifacts.bucket
    path                = "releases"
    namespace_type      = "BUILD_ID"
    packaging           = "NONE"
    encryption_disabled = false
  }

  logs_config {
    cloudwatch_logs {
      status     = "ENABLED"
      group_name = "/aws/codebuild/${local.project}"
    }
  }
}

# ---- sign and publish ------------------------------------------------------------------------------------------------

resource "aws_iam_role" "sign" {
  name               = local.sign_project
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

data "aws_iam_policy_document" "sign" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:us-east-1:*:log-group:/aws/codebuild/${local.sign_project}", "arn:aws:logs:us-east-1:*:log-group:/aws/codebuild/${local.sign_project}:*"]
  }
  statement {
    sid       = "SigningKey"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [data.aws_secretsmanager_secret.signing_key.arn]
  }
  statement {
    sid       = "ArtifactsBucket"
    actions   = ["s3:GetBucketAcl", "s3:GetBucketLocation", "s3:ListBucket"]
    resources = [aws_s3_bucket.artifacts.arn]
  }
  statement {
    sid       = "ReadUnsignedOutput"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.artifacts.arn}/releases/*"]
  }
  statement {
    sid       = "StoreSignedOutput"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.artifacts.arn}/signed/*"]
  }
  statement {
    sid       = "SourceConnection"
    actions   = ["codeconnections:GetConnection", "codeconnections:GetConnectionToken", "codeconnections:UseConnection"]
    resources = [var.github_connection_arn]
  }
  dynamic "statement" {
    for_each = var.github_token_secret_arn == "" ? [] : [1]
    content {
      sid       = "OptionalGitHubToken"
      actions   = ["secretsmanager:GetSecretValue"]
      resources = [var.github_token_secret_arn]
    }
  }
}

resource "aws_iam_role_policy" "sign" {
  name   = local.sign_project
  role   = aws_iam_role.sign.id
  policy = data.aws_iam_policy_document.sign.json
}

resource "aws_codebuild_project" "sign" {
  name          = local.sign_project
  description   = "Signs and publishes what factory-release built. Installs no packages and runs no build (BR3)."
  service_role  = aws_iam_role.sign.arn
  build_timeout = 15

  source {
    type            = "GITHUB"
    location        = "https://github.com/${var.repository}.git"
    git_clone_depth = 1
    buildspec       = "release/sign-buildspec.yml"
    auth {
      type     = "CODECONNECTIONS"
      resource = var.github_connection_arn
    }
  }

  environment {
    type                        = "LINUX_CONTAINER"
    image                       = "aws/codebuild/standard:7.0"
    compute_type                = "BUILD_GENERAL1_SMALL"
    privileged_mode             = false
    image_pull_credentials_type = "CODEBUILD"
    environment_variable {
      name  = "REPO"
      value = var.repository
    }
    environment_variable {
      name  = "ARTIFACTS_BUCKET"
      value = aws_s3_bucket.artifacts.bucket
    }
    environment_variable {
      name  = "RELEASE_VERSION"
      value = var.default_release_version
    }
    dynamic "environment_variable" {
      for_each = var.github_token_secret_arn == "" ? [] : [1]
      content {
        name  = "GH_TOKEN"
        value = var.github_token_secret_arn
        type  = "SECRETS_MANAGER"
      }
    }
  }

  artifacts {
    type                = "S3"
    location            = aws_s3_bucket.artifacts.bucket
    path                = "signed"
    namespace_type      = "BUILD_ID"
    packaging           = "NONE"
    encryption_disabled = false
  }

  logs_config {
    cloudwatch_logs {
      status     = "ENABLED"
      group_name = "/aws/codebuild/${local.sign_project}"
    }
  }
}
