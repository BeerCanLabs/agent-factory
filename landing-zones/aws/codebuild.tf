locals {
  dynamic_agents_repository_arn = "arn:aws:ecr:${var.aws_region}:${var.account_id}:repository/${aws_ecr_repository.dynamic_agents.name}"
  agent_runtime_repository_arn  = "arn:aws:ecr:${var.aws_region}:${var.account_id}:repository/${aws_ecr_repository.repo["agent-runtime"].name}"

  # The only image writes any build holds (§6.8 L4): the agent image repository, and no other. No build can delete an
  # image, so none can replace a published tag. tests/agent_builds.tftest.hcl checks this list.
  agent_image_push_statements = [
    {
      Sid      = "RegistryLogin"
      Effect   = "Allow"
      Action   = ["ecr:GetAuthorizationToken"] # has no resource-level permission
      Resource = "*"
    },
    {
      Sid    = "PushAgentImages"
      Effect = "Allow"
      Action = [
        "ecr:BatchCheckLayerAvailability",
        "ecr:GetDownloadUrlForLayer",
        "ecr:BatchGetImage",
        "ecr:DescribeImages",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:CompleteLayerUpload",
        "ecr:PutImage",
      ]
      Resource = local.dynamic_agents_repository_arn
    },
    {
      Sid      = "PullSharedRuntime"
      Effect   = "Allow"
      Action   = ["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"]
      Resource = local.agent_runtime_repository_arn
    },
  ]
}

# Stages (§6.8 L3, §6.14 SK1). Each build runs as one of three identities:
#   source   (codebuild_source, codebuild_skill_checker): may read the source token; runs no submitted code
#   sandbox  (codebuild_sandbox): runs submitted code; may write its own log and nothing else
#   publish  (codebuild): may push the agent image; runs no submitted code
# The stages pass files through this bucket. The sandbox has no access to it: the control plane gives each sandbox build
# a link to read its own source, and one that can store its image once.
resource "aws_s3_bucket" "build_handoff" {
  bucket        = replace(aws_s3_bucket.mind.bucket, "-mind-", "-build-handoff-") # the control plane derives the same name
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "build_handoff" {
  bucket                  = aws_s3_bucket.build_handoff.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "build_handoff" {
  bucket = aws_s3_bucket.build_handoff.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "build_handoff" {
  bucket = aws_s3_bucket.build_handoff.id
  rule {
    id     = "expire"
    status = "Enabled"
    filter {}
    expiration {
      days = 1
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

locals {
  # Creating a log group is authorized on the group, writing to it on its streams.
  build_log_group_arns = {
    for name in ["factory-agent-fetcher", "factory-agent-builder", "factory-agent-publisher", "factory-skills-builder", "factory-skill-checker", "factory-skill-tester"] : name => [
      "arn:aws:logs:${var.aws_region}:${var.account_id}:log-group:/aws/codebuild/${name}",
      "arn:aws:logs:${var.aws_region}:${var.account_id}:log-group:/aws/codebuild/${name}:*",
    ]
  }

  # The whole of what a build that runs submitted code may do. tests/agent_builds.tftest.hcl checks it.
  sandbox_build_statements = [
    {
      Sid      = "OwnLog"
      Effect   = "Allow"
      Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = flatten([for name in ["factory-agent-builder", "factory-skill-tester"] : local.build_log_group_arns[name]])
    },
  ]
}

# What the control plane needs beyond starting builds (iam.tf): the digest a tag points at (L4), the stages iam.tf does
# not name, and the hand-off bucket (to sign the sandbox's links, and to pass on a Skill Builder dry run's package).
resource "aws_iam_policy" "control_plane_builds" {
  name = "${local.name}-control-plane-builds"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadAgentImageDigests"
        Effect   = "Allow"
        Action   = ["ecr:DescribeImages"]
        Resource = [local.dynamic_agents_repository_arn, local.agent_runtime_repository_arn]
      },
      {
        Sid      = "StartBuildStages"
        Effect   = "Allow"
        Action   = ["codebuild:StartBuild", "codebuild:BatchGetBuilds"]
        Resource = [aws_codebuild_project.factory_agent_fetcher.arn, aws_codebuild_project.factory_agent_publisher.arn, aws_codebuild_project.factory_skill_tester.arn]
      },
      {
        Sid      = "ReadBuildStageLogs"
        Effect   = "Allow"
        Action   = ["logs:GetLogEvents"]
        Resource = flatten([for name in ["factory-agent-fetcher", "factory-agent-publisher"] : local.build_log_group_arns[name]])
      },
      {
        Sid      = "BuildHandoff"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject"]
        Resource = "${aws_s3_bucket.build_handoff.arn}/*"
      },
    ]
  })
}

resource "aws_iam_role_policy_attachment" "control_plane_builds" {
  role       = aws_iam_role.control_plane.name
  policy_arn = aws_iam_policy.control_plane_builds.arn
}

# ---- identities ------------------------------------------------------------------------------------------------------

# Publish. It never holds the source token.
resource "aws_iam_role" "codebuild" {
  name = "codebuild"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "codebuild.amazonaws.com"
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "codebuild_policy" {
  name = "codebuild_policy"
  role = aws_iam_role.codebuild.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.agent_image_push_statements, [
      {
        Sid      = "OwnLog"
        Effect   = "Allow"
        Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = flatten([for name in ["factory-agent-publisher", "factory-skills-builder"] : local.build_log_group_arns[name]])
      },
      {
        Sid      = "SkillPackagesRead"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${aws_s3_bucket.skill_packages.arn}/*"
      },
    ])
  })
}

# Fetch, for an agent.
resource "aws_iam_role" "codebuild_source" {
  name = "codebuild-source"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "codebuild.amazonaws.com"
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "codebuild_source" {
  name = "codebuild_source_policy"
  role = aws_iam_role.codebuild_source.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Sid      = "OwnLog"
        Effect   = "Allow"
        Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = local.build_log_group_arns["factory-agent-fetcher"]
      },
      {
        Sid      = "SkillPackagesRead"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${aws_s3_bucket.skill_packages.arn}/*"
      },
      ], var.agent_source_token_secret_arn == "" ? [] : [
      {
        # Read-only token for cloning private agent repositories (see var.agent_source_token_secret_arn).
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = var.agent_source_token_secret_arn
      }
    ])
  })
}

# Test, for an agent and for a skill: the only identity submitted code ever runs beside.
resource "aws_iam_role" "codebuild_sandbox" {
  name = "codebuild-sandbox"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "codebuild.amazonaws.com"
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "codebuild_sandbox" {
  name = "codebuild_sandbox_policy"
  role = aws_iam_role.codebuild_sandbox.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = local.sandbox_build_statements
  })
}

# What each stage may do with the hand-off bucket; the sandbox is not here. Managed policies, so the inline ones stay
# within their shared limit (tests/iam_policy_size.tftest.hcl).
locals {
  handoff_access = {
    agent-source  = { role = aws_iam_role.codebuild_source.name, action = "s3:PutObject", objects = ["agents/*/source.tar.gz", "agents/*/skills.tar.gz"] }
    skill-source  = { role = aws_iam_role.codebuild_skill_checker.name, action = "s3:PutObject", objects = ["skills/*/source.tar.gz"] }
    agent-publish = { role = aws_iam_role.codebuild.name, action = "s3:GetObject", objects = ["agents/*"] }
  }
}

resource "aws_iam_policy" "build_handoff" {
  for_each = local.handoff_access
  name     = "${local.name}-build-handoff-${each.key}"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = [each.value.action]
      Resource = [for o in each.value.objects : "${aws_s3_bucket.build_handoff.arn}/${o}"]
    }]
  })
}

resource "aws_iam_role_policy_attachment" "build_handoff" {
  for_each   = local.handoff_access
  role       = each.value.role
  policy_arn = aws_iam_policy.build_handoff[each.key].arn
}

# ---- admission of an agent -------------------------------------------------------------------------------------------

# Admission (DESIGN_AUTHORITY.md §6.8 L3/L4) is three builds the control plane starts in turn
# (packages/property-manager/src/aws/codebuild.ts), each with AGENT_ID, REPO_URL, GIT_COMMIT (full 40-char SHA), IMAGE_TAG
# (<agentId>-<commit[:12]>, and -<12 hex of a hash of the skill pins> with skills) and HANDOFF (its folder in the hand-off
# bucket). Refusal reasons are exit codes codebuild.ts maps back: 3 = no_tests, 4 = tests_failed, 5 = source_unavailable,
# 6 = hardcoded_secret, 7 = archetype_required (AM1), 8 = the image runs as root (BR1), 9 = build_failed, 10 = push_failed; anything else maps from its stage.
#
# Fetch: clones exactly that commit, checks it without running it, composes the adopted skills (SKILLS, §6.14 SK4: each at
# its approved package hash, compose-skills.sh), and stores source.tar.gz and skills.tar.gz.
resource "aws_codebuild_project" "factory_agent_fetcher" {
  name          = "factory-agent-fetcher"
  service_role  = aws_iam_role.codebuild_source.arn
  build_timeout = 15

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    compute_type    = "BUILD_GENERAL1_SMALL"
    image           = "aws/codebuild/amazonlinux2-x86_64-standard:5.0"
    type            = "LINUX_CONTAINER"
    privileged_mode = false

    environment_variable {
      name  = "HANDOFF_BUCKET"
      value = aws_s3_bucket.build_handoff.bucket
    }
    environment_variable {
      name  = "GIT_TOKEN_SECRET_ID"
      value = var.agent_source_token_secret_arn
    }
    environment_variable {
      name  = "SOURCE_TOKEN_HOSTS"
      value = join(" ", var.agent_source_token_hosts)
    }
    environment_variable {
      name  = "PACKAGE_STORE_URI"
      value = "s3://${aws_s3_bucket.skill_packages.bucket}/packages"
    }
  }

  source {
    type      = "NO_SOURCE"
    buildspec = <<EOF
version: 0.2

env:
  shell: bash

phases:
  install:
    on-failure: ABORT
    commands:
      - echo "Admission fetch for $AGENT_ID at $REPO_URL@$GIT_COMMIT -> $IMAGE_TAG"
      - '[[ "$GIT_COMMIT" =~ ^[0-9a-f]{40}$ ]] || exit 5'
      - |
        PREFIX="$AGENT_ID-$(echo $GIT_COMMIT | cut -c1-12)"
        if [ -n "$SKILLS" ]; then
          [ "$${IMAGE_TAG:0:$${#PREFIX}+1}" = "$PREFIX-" ] && [[ "$${IMAGE_TAG:$${#PREFIX}+1}" =~ ^[0-9a-f]{12}$ ]] || exit 5
        else
          [ "$IMAGE_TAG" = "$PREFIX" ] || exit 5
        fi
      - |
        if [ -n "$SKILLS" ]; then
        cat > /tmp/compose-skills.sh <<'FACTORY_COMPOSE_SKILLS'
        ${indent(8, file("${path.module}/compose-skills.sh"))}
        FACTORY_COMPOSE_SKILLS
        fi
      - |
        AUTH=()
        # The source token goes only to an allowed source host (var.agent_source_token_hosts); any other repo is cloned
        # without it, so a registration can never send the token somewhere else.
        host="$(printf '%s' "$REPO_URL" | sed -E 's#^https://([^/@]+)/.*#\1#' | tr 'A-Z' 'a-z')"; allowed=""
        for h in $SOURCE_TOKEN_HOSTS; do [ "$host" = "$h" ] && allowed=1; done
        if [ -n "$GIT_TOKEN_SECRET_ID" ] && [ -n "$allowed" ]; then
          GIT_TOKEN="$(aws secretsmanager get-secret-value --secret-id "$GIT_TOKEN_SECRET_ID" --query SecretString --output text)" || exit 5
          AUTH=(-c "http.extraHeader=Authorization: Basic $(printf 'x-access-token:%s' "$GIT_TOKEN" | base64 -w0)")
          unset GIT_TOKEN
        fi
        GIT_TERMINAL_PROMPT=0 git "$${AUTH[@]}" clone --no-checkout -- "$REPO_URL" agent-repo || exit 5
        unset AUTH
      - cd agent-repo && git checkout --detach "$GIT_COMMIT" && [ "$(git rev-parse HEAD)" = "$GIT_COMMIT" ] || exit 5
  pre_build:
    on-failure: ABORT
    commands:
      - |
        cd "$CODEBUILD_SRC_DIR/agent-repo"
        ${indent(8, file("${path.module}/build-stages/scan-source.sh"))}
  build:
    on-failure: ABORT
    commands:
      # Outside the checkout: nothing in it may be picked up by the tools below.
      - mkdir -p /tmp/stage && cd /tmp/stage && tar -czf source.tar.gz -C "$CODEBUILD_SRC_DIR/agent-repo" . || exit 5
      - |
        cd /tmp/stage
        if [ -n "$SKILLS" ]; then
          bash /tmp/compose-skills.sh /tmp/factory-skills; RC=$?
          [ "$RC" -eq 0 ] || exit "$RC"
          tar -czf skills.tar.gz -C /tmp/factory-skills . || exit 5
          aws s3 cp --only-show-errors skills.tar.gz "s3://$HANDOFF_BUCKET/$HANDOFF/skills.tar.gz" || exit 5
        fi
        aws s3 cp --only-show-errors source.tar.gz "s3://$HANDOFF_BUCKET/$HANDOFF/source.tar.gz" || exit 5
EOF
  }
}

# Test: builds the image from the agent's Dockerfile, stores it through IMAGE_UPLOAD_URL (a link that works once), then
# runs the agent's tests. It runs submitted code, so it has no source token, registry access or bucket access.
resource "aws_codebuild_project" "factory_agent_builder" {
  name          = "factory-agent-builder"
  service_role  = aws_iam_role.codebuild_sandbox.arn
  build_timeout = 60

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    compute_type    = "BUILD_GENERAL1_SMALL"
    image           = "aws/codebuild/amazonlinux2-x86_64-standard:5.0"
    type            = "LINUX_CONTAINER"
    privileged_mode = true # docker build
  }

  source {
    type      = "NO_SOURCE"
    buildspec = <<EOF
version: 0.2

env:
  shell: bash

phases:
  install:
    on-failure: ABORT
    commands:
      - mkdir -p agent-repo && curl -fsS -o /tmp/source.tar.gz "$SOURCE_URL" && tar -xzf /tmp/source.tar.gz -C agent-repo || exit 5
  pre_build:
    on-failure: ABORT
    commands:
      - |
        cd "$CODEBUILD_SRC_DIR/agent-repo"
        ${indent(8, file("${path.module}/build-stages/build-image.sh"))}
      - |
        docker save agent-image:build | gzip -1 > /tmp/image.tar.gz || exit 9
        curl -fsS -X PUT -H "If-None-Match: *" -T /tmp/image.tar.gz "$IMAGE_UPLOAD_URL" || exit 10
  build:
    on-failure: ABORT
    commands:
      - |
        cd "$CODEBUILD_SRC_DIR/agent-repo"
        ${indent(8, file("${path.module}/build-stages/test-agent.sh"))}
EOF
  }
}

# Publish: adds the skills and the labels to the stored image without running it, and pushes the tag once (L4).
resource "aws_codebuild_project" "factory_agent_publisher" {
  name          = "factory-agent-publisher"
  service_role  = aws_iam_role.codebuild.arn
  build_timeout = 30

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    compute_type    = "BUILD_GENERAL1_SMALL"
    image           = "aws/codebuild/amazonlinux2-x86_64-standard:5.0"
    type            = "LINUX_CONTAINER"
    privileged_mode = true # docker load and build

    environment_variable {
      name  = "ECR_REPO_URI"
      value = aws_ecr_repository.dynamic_agents.repository_url
    }
    environment_variable {
      name  = "HANDOFF_BUCKET"
      value = aws_s3_bucket.build_handoff.bucket
    }
  }

  source {
    type      = "NO_SOURCE"
    buildspec = <<EOF
version: 0.2

env:
  shell: bash

phases:
  install:
    on-failure: ABORT
    commands:
      - mkdir -p /tmp/seal && cd /tmp/seal && aws s3 cp --only-show-errors "s3://$HANDOFF_BUCKET/$HANDOFF/image.tar.gz" image.tar.gz || exit 9
      - |
        cd /tmp/seal
        if [ -n "$SKILLS" ]; then
          mkdir skills && aws s3 cp --only-show-errors "s3://$HANDOFF_BUCKET/$HANDOFF/skills.tar.gz" skills.tar.gz && tar -xzf skills.tar.gz -C skills || exit 9
        fi
  build:
    on-failure: ABORT
    commands:
      - |
        cd /tmp/seal
        TARGET="$ECR_REPO_URI:$IMAGE_TAG"
        ${indent(8, file("${path.module}/build-stages/seal-image.sh"))}
  post_build:
    on-failure: ABORT
    commands:
      - aws ecr get-login-password --region $AWS_DEFAULT_REGION | docker login --username AWS --password-stdin $ECR_REPO_URI || exit 10
      - |
        ${indent(8, file("${path.module}/build-stages/push-once.sh"))}
EOF
  }
}

# ---- skills on the shared runtime ------------------------------------------------------------------------------------

# Skills on the shared runtime (§6.18 CF6, §6.14 SK4, TSK-272). An agent created from a configuration has no repository to
# build; when it has adopted skills, the control plane starts this project with AGENT_ID, BASE_IMAGE (the pinned shared
# runtime image), RUNTIME_COMMIT (the commit that image was built from), SKILLS (the pins) and IMAGE_TAG
# (<agentId>-<runtime commit[:12]>-<12 hex of a hash of the skill pins>). It fetches each skill at its commit, checks it
# (compose-skills.sh, the same checks as an agent's image), adds one layer holding the skills and /opt/factory/skills.json
# on the runtime image, and pushes the result. It reads no agent source and runs no submitted code (a publish stage, L3). BASE_IMAGE must be in the
# runtime's own registry. Exit codes are the agent builder's: 5 = a pin or base that is not acceptable, 6 = a hard-coded credential.
resource "aws_codebuild_project" "factory_skills_builder" {
  name         = "factory-skills-builder"
  service_role = aws_iam_role.codebuild.arn

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    compute_type    = "BUILD_GENERAL1_SMALL"
    image           = "aws/codebuild/amazonlinux2-x86_64-standard:5.0"
    type            = "LINUX_CONTAINER"
    privileged_mode = true

    environment_variable {
      name  = "ECR_REPO_URI"
      value = aws_ecr_repository.dynamic_agents.repository_url
    }
    environment_variable {
      name  = "RUNTIME_REPO_URI"
      value = aws_ecr_repository.repo["agent-runtime"].repository_url
    }
    environment_variable {
      name  = "PACKAGE_STORE_URI"
      value = "s3://${aws_s3_bucket.skill_packages.bucket}/packages"
    }
  }

  source {
    type      = "NO_SOURCE"
    buildspec = <<EOF
version: 0.2

env:
  shell: bash

phases:
  install:
    on-failure: ABORT
    commands:
      - echo "Skills build for $AGENT_ID on $BASE_IMAGE -> $IMAGE_TAG"
      - '[[ "$RUNTIME_COMMIT" =~ ^[0-9a-f]{40}$ ]] || exit 5'
      - '[ -n "$SKILLS" ] || exit 5'
      - |
        PREFIX="$AGENT_ID-$(echo $RUNTIME_COMMIT | cut -c1-12)"
        [ "$${IMAGE_TAG:0:$${#PREFIX}+1}" = "$PREFIX-" ] && [[ "$${IMAGE_TAG:$${#PREFIX}+1}" =~ ^[0-9a-f]{12}$ ]] || exit 5
      # The base is the factory's own runtime image, by registry path: no other image is layered on.
      - '[[ "$BASE_IMAGE" =~ ^[A-Za-z0-9./:@_-]+$ ]] && [ "$${BASE_IMAGE%%[:@]*}" = "$RUNTIME_REPO_URI" ] || exit 5'
      - |
        cat > /tmp/compose-skills.sh <<'FACTORY_COMPOSE_SKILLS'
        ${indent(8, file("${path.module}/compose-skills.sh"))}
        FACTORY_COMPOSE_SKILLS
  pre_build:
    on-failure: ABORT
    commands:
      - aws ecr get-login-password --region $AWS_DEFAULT_REGION | docker login --username AWS --password-stdin $ECR_REPO_URI
      - docker pull "$BASE_IMAGE" || exit 5
      - |
        bash /tmp/compose-skills.sh /tmp/factory-skills; RC=$?
        [ "$RC" -eq 0 ] || exit "$RC"
  build:
    on-failure: ABORT
    commands:
      - docker build --label "org.opencontainers.image.revision=$RUNTIME_COMMIT" --build-arg "BASE=$BASE_IMAGE" -t "$ECR_REPO_URI:$IMAGE_TAG" /tmp/factory-skills || exit 1
  post_build:
    on-failure: ABORT
    commands:
      - |
        ${indent(8, file("${path.module}/build-stages/push-once.sh"))}
EOF
  }
}

# ---- skill checks ----------------------------------------------------------------------------------------------------

# SK1 skill checks (DESIGN_AUTHORITY.md §6.14, TSK-054): the source stage, with no image registry access. It fetches a
# registered skill and checks its code without running it; the tests run in factory-skill-tester, in the sandbox.
resource "aws_iam_role" "codebuild_skill_checker" {
  name = "codebuild-skill-checker"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "codebuild.amazonaws.com"
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "codebuild_skill_checker" {
  name = "codebuild_skill_checker_policy"
  role = aws_iam_role.codebuild_skill_checker.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Sid      = "OwnLog"
        Effect   = "Allow"
        Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = local.build_log_group_arns["factory-skill-checker"]
      },
      {
        Sid      = "SkillPackagesRead"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${aws_s3_bucket.skill_packages.arn}/*"
      }
      ], var.agent_source_token_secret_arn == "" ? [] : [
      {
        # The same read-only token agent admission uses to clone private repositories.
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = var.agent_source_token_secret_arn
      }
    ])
  })
}

# Skill checks (SK1) are two builds the control plane starts in turn (packages/control-plane/src/aws/skill-checker.ts).
# This one starts with SKILL_ID, SKILL_VERSION, REPO_URL, GIT_COMMIT (full SHA), SKILL_PATH, SKILL_MANIFEST_B64 (the
# registered manifest) and HANDOFF. It fetches exactly that source, with the agent fetcher's token handling, reads it with
# the check script, and exports SKILL_CHECK_RESULT ({"passed": bool, "failures": [...]}), which the control plane reads from
# BatchGetBuilds. It runs none of the skill, and stores the source for the test stage only when it passed. The script is
# packages/registrar/src/skill-checks.ts SKILL_CHECK_SCRIPT, embedded verbatim; skill-checks.test.ts fails if the two
# differ. It runs in CodeBuild's own network (it needs the git host), never inside the factory VPC, and is not privileged.
resource "aws_codebuild_project" "factory_skill_checker" {
  name          = "factory-skill-checker"
  service_role  = aws_iam_role.codebuild_skill_checker.arn
  build_timeout = 20

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    compute_type    = "BUILD_GENERAL1_SMALL"
    image           = "aws/codebuild/amazonlinux2-x86_64-standard:5.0"
    type            = "LINUX_CONTAINER"
    privileged_mode = false

    environment_variable {
      name  = "HANDOFF_BUCKET"
      value = aws_s3_bucket.build_handoff.bucket
    }
    environment_variable {
      name  = "GIT_TOKEN_SECRET_ID"
      value = var.agent_source_token_secret_arn
    }
    environment_variable {
      name  = "SOURCE_TOKEN_HOSTS"
      value = join(" ", var.agent_source_token_hosts)
    }
    environment_variable {
      name  = "PACKAGE_STORE_URI"
      value = "s3://${aws_s3_bucket.skill_packages.bucket}/packages"
    }
  }

  source {
    type      = "NO_SOURCE"
    buildspec = <<EOF
version: 0.2

env:
  shell: bash
  exported-variables:
    - SKILL_CHECK_RESULT

phases:
  install:
    on-failure: ABORT
    runtime-versions:
      python: 3.12
    commands:
      - |
        cat > /tmp/skill_check.py <<'PY'
        """Factory checks on one skill version's code, read and never run (DESIGN_AUTHORITY.md 6.14 SK1)."""
        import argparse, ast, base64, json, os, re, sys

        SKIP_DIRS = {'.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', '.github'}
        DOC_EXT = {'.md', '.rst', '.txt', '.adoc'}
        CONFIG_EXT = {'.js', '.mjs', '.cjs', '.ts', '.sh', '.json', '.yaml', '.yml', '.cfg', '.ini', '.toml', '.env'}
        METADATA_FILES = {'skill.yaml', 'pyproject.toml', 'setup.cfg', 'package.json', 'package-lock.json'}

        KNOWN = re.compile(r'github_pat_[A-Za-z0-9_]{20,}|ghp_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-ant-[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|ntn_[A-Za-z0-9]{30,}|secret_[A-Za-z0-9]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----')
        GENERIC = re.compile(r'(secret|password|passwd|api_?key|token|client_secret)[A-Za-z0-9_]*["\']?\s*[:=]\s*["\']([A-Za-z0-9_/+=.-]{20,})["\']', re.IGNORECASE)
        PLACEHOLDER = re.compile(r'example|EXAMPLE|placeholder|your[-_]|changeme|<[a-z_]+>')

        SDK_MODULES = ('boto3', 'botocore', 'aiobotocore', 'aioboto3', 'anthropic', 'openai', 'xai', 'xai_sdk', 'vertexai', 'google.cloud', 'google.genai', 'google.generativeai', 'google.ai.generativelanguage')
        SDK_PACKAGES = re.compile(r'^(boto3|botocore|aiobotocore|aioboto3|anthropic|openai|xai|xai-sdk|vertexai|google-genai|google-generativeai|google-ai-generativelanguage|google-cloud(-[a-z0-9-]+)?)$')

        URL = re.compile(r'\b(?:https?|wss?|ftp)://([^/\s"\'<>:]+)', re.IGNORECASE)
        # GAP-430, TSK-525: namespace identifiers that are names, never fetched (the JSON Schema meta-schema, W3C XML namespaces).
        # The whole URI must match, and it must sit where a namespace id goes (after xmlns= or xmlns:x=, or as a $schema
        # value), so a call that fetches one of these URIs, or any other path on these hosts, is still a hard-coded host.
        NS_URI = re.compile(r'^https?://(?:json-schema\.org/(?:draft-0[0-9]/|draft/[0-9]{4}-[0-9]{2}/)?schema#?|www\.w3\.org/(?:2000/svg|1999/xlink|1999/xhtml|XML/1998/namespace|2000/xmlns/?|1998/Math/MathML))$', re.IGNORECASE)
        NS_BEFORE = re.compile(r'(?:\bxmlns(?::[A-Za-z_][A-Za-z0-9_.-]*)?\s*=\s*|[\x22\x27]\$schema[\x22\x27]\s*:\s*)[\x22\x27]$')
        URI_AT = re.compile(r'(?:https?|wss?|ftp)://[^\s\x22\x27<>]+', re.IGNORECASE)
        HOST = re.compile(r'^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|ai|dev|app|gg|co|cloud|xyz|uk|eu)(?::\d+)?(?:/.*)?$', re.IGNORECASE)
        IPV4 = re.compile(r'^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d+)?(?:/.*)?$')

        MAX_FAILURES, MAX_RESULT_CHARS = 20, 1000

        def rel_files(root):
            out = []
            for base, dirs, files in os.walk(root):
                dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
                for name in sorted(files): out.append(os.path.relpath(os.path.join(base, name), root).replace(os.sep, '/'))
            return out

        def read_text(root, rel):
            try:
                with open(os.path.join(root, rel), 'rb') as f: data = f.read()
            except OSError: return None
            return None if b'\0' in data[:8192] else data.decode('utf-8', errors='replace')

        def is_vendor(rel): parts = rel.split('/'); return len(parts) > 1 and parts[0] == 'vendor'
        def is_doc(rel): parts = rel.split('/'); return os.path.splitext(rel)[1].lower() in DOC_EXT or any(p in ('docs', 'doc', 'examples') for p in parts[:-1])
        def is_test(rel):
            if is_vendor(rel): return False
            parts = rel.split('/'); name = parts[-1]
            return any(p in ('test', 'tests', 'testing') for p in parts[:-1]) or name.startswith('test_') or name.endswith('_test.py') or name == 'conftest.py'

        def external_host(host):
            h = host.lower().rstrip('.')
            if h in ('localhost', '0.0.0.0') or h.endswith(('.internal', '.local', '.localhost', '.example', '.invalid', '.test')): return False
            if h in ('example.com', 'example.org', 'example.net') or any(h.endswith('.' + z) for z in ('example.com', 'example.org', 'example.net')): return False
            m = IPV4.match(h)
            if m:
                a, b = int(m.group(1)), int(m.group(2))
                return not (a in (0, 10, 127) or (a == 169 and b == 254) or (a == 172 and 16 <= b <= 31) or (a == 192 and b == 168))
            return True

        def namespace_uri(text, at):
            m = URI_AT.match(text, at)
            return bool(m) and bool(NS_BEFORE.search(text[max(0, at - 80):at])) and bool(NS_URI.match(m.group(0).rstrip('.,;)]\x7d')))

        def url_hosts(text):
            return [m.group(1) for m in URL.finditer(text) if external_host(m.group(1)) and not namespace_uri(text, m.start())]

        def hosts_in(text):
            found = url_hosts(text)
            s = text.strip()
            if not found and (HOST.match(s) or IPV4.match(s)) and external_host(s.split('/')[0].split(':')[0]): found.append(s.split('/')[0])
            return found

        def check_secrets(root, files, failures):
            for rel in files:
                text = read_text(root, rel)
                if text is None: continue
                for n, line in enumerate(text.splitlines(), 1):
                    g = GENERIC.search(line)
                    generic = g and re.search(r'[a-z]', g.group(2)) and re.search(r'[0-9]', g.group(2)) and not PLACEHOLDER.search(line)
                    if KNOWN.search(line) or generic: failures.append('secrets: %s:%d looks like a hard-coded credential' % (rel, n))

        def module_of(node):
            names = []
            if isinstance(node, ast.Import): names = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom) and node.module and not node.level: names = [node.module] + [node.module + '.' + a.name for a in node.names]
            elif isinstance(node, ast.Call) and node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
                f = node.func; fname = f.attr if isinstance(f, ast.Attribute) else f.id if isinstance(f, ast.Name) else ''
                if fname in ('__import__', 'import_module'): names = [node.args[0].value]
            return names

        def sdk_of(name):
            for m in SDK_MODULES:
                if name == m or name.startswith(m + '.'): return m

        def docstring_nodes(tree):
            ids = set()
            for node in ast.walk(tree):
                if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.body:
                    first = node.body[0]
                    if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str): ids.add(id(first.value))
            return ids

        def check_python(root, files, failures):
            for rel in files:
                if not rel.endswith('.py'): continue
                text = read_text(root, rel)
                if text is None: continue
                try: tree = ast.parse(text, filename=rel)
                except SyntaxError as e: failures.append('build: %s:%s does not parse as Python (%s)' % (rel, e.lineno, e.msg)); continue
                docs, exempt = docstring_nodes(tree), is_test(rel) or is_doc(rel) or is_vendor(rel)
                for node in ast.walk(tree):
                    for name in module_of(node):
                        sdk = sdk_of(name)
                        if sdk: failures.append('provider SDK: %s:%d imports %s' % (rel, node.lineno, sdk)); break
                    if exempt or not isinstance(node, ast.Constant) or not isinstance(node.value, str) or id(node) in docs: continue
                    for host in hosts_in(node.value)[:1]: failures.append('hosts: %s:%d hard-codes %s' % (rel, node.lineno, host))

        def check_other_hosts(root, files, failures):
            for rel in files:
                name = rel.split('/')[-1]
                if rel.endswith('.py') or name in METADATA_FILES or is_test(rel) or is_doc(rel) or is_vendor(rel): continue
                if os.path.splitext(name)[1].lower() not in CONFIG_EXT: continue
                text = read_text(root, rel)
                if text is None: continue
                for n, line in enumerate(text.splitlines(), 1):
                    hosts = url_hosts(line)
                    if hosts: failures.append('hosts: %s:%d hard-codes %s' % (rel, n, hosts[0]))

        def requirement_name(spec):
            m = re.match(r'\s*([A-Za-z0-9][A-Za-z0-9._-]*)', spec)
            return re.sub(r'[._]+', '-', m.group(1).lower()) if m else None

        def check_dependencies(root, files, failures):
            for rel in files:
                name, deps = rel.split('/')[-1], []
                if re.match(r'^requirements.*\.(txt|in)$', name):
                    for n, line in enumerate((read_text(root, rel) or '').splitlines(), 1):
                        line = line.split('#', 1)[0].strip()
                        if line and not line.startswith('-'): deps.append((requirement_name(line), n))
                elif name == 'pyproject.toml':
                    try:
                        import tomllib
                        with open(os.path.join(root, rel), 'rb') as f: data = tomllib.load(f)
                    except Exception as e: failures.append('build: %s is not valid TOML (%s)' % (rel, e)); continue
                    project = data.get('project', {})
                    specs = list(project.get('dependencies', []))
                    for group in project.get('optional-dependencies', {}).values(): specs += list(group)
                    for group in data.get('dependency-groups', {}).values(): specs += [g for g in group if isinstance(g, str)]
                    poetry = data.get('tool', {}).get('poetry', {})
                    specs += list(poetry.get('dependencies', {}).keys())
                    for group in poetry.get('group', {}).values(): specs += list(group.get('dependencies', {}).keys())
                    deps += [(requirement_name(s), 0) for s in specs if isinstance(s, str)]
                for dep, n in deps:
                    if dep and SDK_PACKAGES.match(dep):
                        failures.append('provider SDK: %s depends on %s' % ('%s:%d' % (rel, n) if n else rel, dep))

        def parse_scalar(s):
            s = s.strip()
            if not s: return None
            if s[0] in '"\'' and s[-1] == s[0] and len(s) > 1: return s[1:-1]
            if s.startswith('[') and s.endswith(']'): return [parse_scalar(x) for x in s[1:-1].strip().split(',')] if s[1:-1].strip() else []
            if s.startswith('{') and s.endswith('}'): return dict((k.strip(), parse_scalar(v)) for k, v in (p.split(':', 1) for p in s[1:-1].strip().split(','))) if s[1:-1].strip() else {}
            if s in ('true', 'True'): return True
            if s in ('false', 'False'): return False
            if s in ('null', '~'): return None
            return s

        def strip_comment(line):
            out, quote = [], None
            for i, ch in enumerate(line):
                if quote:
                    if ch == quote: quote = None
                elif ch in '"\'' and (i == 0 or line[i - 1] in ' \t:[,{'): quote = ch
                elif ch == '#' and (i == 0 or line[i - 1] in ' \t'): break
                out.append(ch)
            return ''.join(out).rstrip()

        def mini_yaml(text):
            lines = []
            for raw in text.splitlines():
                line = strip_comment(raw)
                if line.strip() and line.strip() != '---': lines.append((len(line) - len(line.lstrip(' ')), line.strip()))
            pos = [0]
            def block(indent):
                if pos[0] >= len(lines): return None
                if lines[pos[0]][1].startswith('- '):
                    out = []
                    while pos[0] < len(lines) and lines[pos[0]][0] == indent and lines[pos[0]][1].startswith('-'):
                        item = lines[pos[0]][1][1:].strip()
                        if re.match(r'^[A-Za-z0-9_-]+:(\s|$)', item): lines[pos[0]] = (indent + 2, item); out.append(block(indent + 2))
                        else: pos[0] += 1; out.append(parse_scalar(item))
                    return out
                out = {}
                while pos[0] < len(lines) and lines[pos[0]][0] == indent and not lines[pos[0]][1].startswith('- '):
                    key, _, rest = lines[pos[0]][1].partition(':'); pos[0] += 1
                    if rest.strip(): out[key.strip()] = parse_scalar(rest)
                    elif pos[0] < len(lines) and lines[pos[0]][0] > indent: out[key.strip()] = block(lines[pos[0]][0])
                    elif pos[0] < len(lines) and lines[pos[0]][0] == indent and lines[pos[0]][1].startswith('- '): out[key.strip()] = block(indent)
                    else: out[key.strip()] = None
                return out
            return block(lines[0][0]) if lines else {}

        def load_yaml(text):
            if os.environ.get('SKILL_CHECK_NO_PYYAML') != '1':
                try: import yaml; return yaml.safe_load(text)
                except ImportError: pass
            return mini_yaml(text)

        def normalize(value):
            if isinstance(value, dict):
                out = dict((k, normalize(v)) for k, v in value.items() if k != 'spec')
                if out.get('visibility') == 'public': del out['visibility']
                return dict((k, v) for k, v in out.items() if v not in (None, [], {}, ''))
            if isinstance(value, list): return [normalize(v) for v in value]
            return value

        def diff_keys(a, b, prefix=''):
            keys = []
            for k in sorted(set(a) | set(b)):
                x, y = a.get(k), b.get(k)
                if isinstance(x, dict) and isinstance(y, dict): keys += diff_keys(x, y, prefix + k + '.')
                elif x != y: keys.append(prefix + k)
            return keys

        def check_manifest(root, registered, failures):
            path = os.path.join(root, 'skill.yaml')
            if not os.path.isfile(path): failures.append('manifest: no skill.yaml in the skill folder at this commit'); return
            try: found = load_yaml(read_text(root, 'skill.yaml') or '')
            except Exception as e: failures.append('manifest: skill.yaml does not parse (%s)' % str(e).splitlines()[0][:120]); return
            if not isinstance(found, dict): failures.append('manifest: skill.yaml is not a mapping'); return
            keys = diff_keys(normalize(found), normalize(registered))
            if keys: failures.append('manifest: skill.yaml at this commit does not match the registered manifest (%s)' % ', '.join(keys[:8]))

        def check_entry(root, entry, failures):
            if entry and not any(os.path.isfile(os.path.join(root, c)) for c in [entry, entry.replace('.', '/') + '.py', os.path.join(entry.replace('.', '/'), '__init__.py')]):
                failures.append('build: entry %s is not a file or module in the skill folder' % entry)

        def result(failures):
            shown = failures[:MAX_FAILURES]
            while True:
                more = len(failures) - len(shown)
                items = shown + (['... and %d more (see the check log)' % more] if more else [])
                out = json.dumps({'passed': not failures, 'failures': items}, separators=(',', ':'))
                if len(out) <= MAX_RESULT_CHARS or not shown: return out
                shown = shown[:-1]

        def main():
            ap = argparse.ArgumentParser()
            ap.add_argument('--dir', default='.')
            ap.add_argument('--manifest-b64', default=os.environ.get('SKILL_MANIFEST_B64', ''))
            ap.add_argument('--out', default='')
            args = ap.parse_args()
            root, failures = os.path.abspath(args.dir), []
            try: registered = json.loads(base64.b64decode(args.manifest_b64).decode('utf-8')) if args.manifest_b64 else None
            except Exception: registered = None
            if not isinstance(registered, dict): failures.append('manifest: the registered manifest was not passed to the check'); registered = {}
            if not os.path.isdir(root): failures.append('source: the skill folder does not exist at this commit')
            else:
                files, language = rel_files(root), str(registered.get('language', ''))
                check_manifest(root, registered, failures); check_secrets(root, files, failures); check_dependencies(root, files, failures); check_other_hosts(root, files, failures)
                if language == 'python':
                    check_entry(root, str(registered.get('entry', '')), failures)
                    check_python(root, files, failures)
                else: failures.append('language: %s is not supported by the factory checks yet (supported: python)' % (language or '(none)'))
            out = result(failures)
            for f in failures: print('SKILL CHECK FAILED: ' + f)
            print('SKILL_CHECK_RESULT=' + out)
            if args.out:
                with open(args.out, 'w') as f: f.write(out)

        if __name__ == '__main__':
            main()
        PY
  build:
    on-failure: ABORT
    commands:
      - echo "Skill check for $SKILL_ID@$SKILL_VERSION at $REPO_URL@$GIT_COMMIT ($SKILL_PATH)"
      - |
        SKILL_CHECK_RESULT='{"passed":false,"failures":["checks: the check did not run"]}'
        if [ -n "$PACKAGE_HASH" ]; then
          if ! [[ "$PACKAGE_HASH" =~ ^[0-9a-f]{64}$ ]]; then
            SKILL_CHECK_RESULT='{"passed":false,"failures":["source: package hash must be 64 hex characters"]}'
          else
            mkdir -p "skill-repo/$SKILL_PATH"
            PKG_FILE="/tmp/$PACKAGE_HASH.tar.gz"
            if [ -n "$PACKAGE_STORE_URI" ] && [[ "$PACKAGE_STORE_URI" =~ ^s3:// ]]; then
              aws s3 cp "$${PACKAGE_STORE_URI%/}/packages/$PACKAGE_HASH.tar.gz" "$PKG_FILE" || \
              aws s3 cp "$${PACKAGE_STORE_URI%/}/$PACKAGE_HASH.tar.gz" "$PKG_FILE" || true
            fi
            if [ -f "$PKG_FILE" ] && [ "$(python3 -c "import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], 'rb').read()).hexdigest())" "$PKG_FILE")" = "$PACKAGE_HASH" ]; then
              if ! tar -xzf "$PKG_FILE" -C "skill-repo/$SKILL_PATH"; then
                SKILL_CHECK_RESULT='{"passed":false,"failures":["package: extraction failed (corrupt or invalid tar.gz)"]}'
              elif ! python3 /tmp/skill_check.py --dir "skill-repo/$SKILL_PATH" --out /tmp/skill-check.json; then
                SKILL_CHECK_RESULT='{"passed":false,"failures":["check: skill check execution failed"]}'
              elif [ -s /tmp/skill-check.json ]; then
                SKILL_CHECK_RESULT="$(cat /tmp/skill-check.json)"
              fi
            else
              SKILL_CHECK_RESULT="{\"passed\":false,\"failures\":[\"source: could not fetch package $PACKAGE_HASH from package store\"]}"
            fi
          fi
        elif ! [[ "$GIT_COMMIT" =~ ^[0-9a-f]{40}$ ]] || [[ "$SKILL_PATH" == /* || "$SKILL_PATH" == *..* ]]; then
          SKILL_CHECK_RESULT='{"passed":false,"failures":["source: the pin must be a full commit and a folder inside the repository"]}'
        else
          AUTH=()
          # The source token goes only to an allowed source host; any other repo is cloned without it.
          host="$(printf '%s' "$REPO_URL" | sed -E 's#^https://([^/@]+)/.*#\1#' | tr 'A-Z' 'a-z')"; allowed=""
          for h in $SOURCE_TOKEN_HOSTS; do [ "$host" = "$h" ] && allowed=1; done
          if [ -n "$GIT_TOKEN_SECRET_ID" ] && [ -n "$allowed" ]; then
            GIT_TOKEN="$(aws secretsmanager get-secret-value --secret-id "$GIT_TOKEN_SECRET_ID" --query SecretString --output text)" || GIT_TOKEN=""
            [ -n "$GIT_TOKEN" ] && AUTH=(-c "http.extraHeader=Authorization: Basic $(printf 'x-access-token:%s' "$GIT_TOKEN" | base64 -w0)")
            unset GIT_TOKEN
          fi
          if GIT_TERMINAL_PROMPT=0 git "$${AUTH[@]}" clone --no-checkout -- "$REPO_URL" skill-repo \
            && (cd skill-repo && git -c advice.detachedHead=false checkout --detach "$GIT_COMMIT" && [ "$(git rev-parse HEAD)" = "$GIT_COMMIT" ]); then
            unset AUTH
            python3 /tmp/skill_check.py --dir "skill-repo/$SKILL_PATH" --out /tmp/skill-check.json || true
            if [ -s /tmp/skill-check.json ]; then SKILL_CHECK_RESULT="$(cat /tmp/skill-check.json)"; fi
          else
            SKILL_CHECK_RESULT='{"passed":false,"failures":["source: could not fetch the repository at the pinned commit"]}'
          fi
          unset AUTH
        fi
        # Only a skill that passed goes on to the test stage, which is the first to run any of it.
        if [[ "$SKILL_CHECK_RESULT" == '{"passed":true,'* ]]; then
          tar -czf /tmp/source.tar.gz -C "skill-repo/$SKILL_PATH" . && aws s3 cp --only-show-errors /tmp/source.tar.gz "s3://$HANDOFF_BUCKET/$HANDOFF/source.tar.gz" \
            || SKILL_CHECK_RESULT='{"passed":false,"failures":["checks: the source could not be passed to the test stage"]}'
        fi
        export SKILL_CHECK_RESULT
        echo "SKILL_CHECK_RESULT=$SKILL_CHECK_RESULT"
EOF
  }
}

# The test stage: runs the skill's tests and dry run (SKILL_TEST_SCRIPT, embedded verbatim) from SOURCE_URL, a link to that
# skill's source alone, and exports SKILL_TEST_RESULT. The skill's code runs as an unprivileged user, so it can neither
# write the result nor read this build's environment, and the build's identity can only write its own log.
resource "aws_codebuild_project" "factory_skill_tester" {
  name          = "factory-skill-tester"
  service_role  = aws_iam_role.codebuild_sandbox.arn
  build_timeout = 30

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    compute_type    = "BUILD_GENERAL1_SMALL"
    image           = "aws/codebuild/amazonlinux2-x86_64-standard:5.0"
    type            = "LINUX_CONTAINER"
    privileged_mode = false
  }

  source {
    type      = "NO_SOURCE"
    buildspec = <<EOF
version: 0.2

env:
  shell: bash
  exported-variables:
    - SKILL_TEST_RESULT

phases:
  install:
    on-failure: ABORT
    runtime-versions:
      python: 3.12
    commands:
      - |
        cat > /tmp/skill_test.py <<'PY'
        """Runs one skill version's tests and dry run (DESIGN_AUTHORITY.md 6.14 SK1), in the test stage only (6.8 L3).
        With --user the skill's code runs as that user: it can neither write this program's result nor read its environment."""
        import argparse, base64, json, os, re, signal, subprocess, sys, tempfile

        SKIP_DIRS = {'.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', '.github'}
        MAX_FAILURES, MAX_RESULT_CHARS = 20, 1000
        TIMEOUT = 600

        def rel_files(root):
            out = []
            for base, dirs, files in os.walk(root):
                dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
                for name in sorted(files): out.append(os.path.relpath(os.path.join(base, name), root).replace(os.sep, '/'))
            return out

        def read_text(root, rel):
            try:
                with open(os.path.join(root, rel), 'rb') as f: data = f.read()
            except OSError: return None
            return None if b'\0' in data[:8192] else data.decode('utf-8', errors='replace')

        def has_pytest_config(root, files):
            if 'pytest.ini' in files or any(f.split('/')[-1] == 'conftest.py' for f in files): return True
            return any(name in files and marker in (read_text(root, name) or '') for name, marker in (('pyproject.toml', '[tool.pytest.ini_options]'), ('setup.cfg', '[tool:pytest]'), ('tox.ini', '[pytest]')))

        def owned_by(uid):
            for pid in filter(str.isdigit, os.listdir('/proc')):
                try:
                    if int(pid) != os.getpid() and os.stat('/proc/' + pid).st_uid == uid: yield int(pid)
                except OSError: pass

        class Runner:
            """Starts the skill's code with a small environment, and ends whatever it leaves running."""
            def __init__(self, uid, home):
                self.uid = uid
                self.env = dict((k, v) for k, v in os.environ.items() if k in ('PATH', 'LANG', 'LC_ALL', 'PIP_INDEX_URL', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'HTTPS_PROXY', 'HTTP_PROXY'))
                self.env.update(HOME=home, TMPDIR=home, PYTHONDONTWRITEBYTECODE='1', NO_COLOR='1', PYTHON_COLORS='0', PIP_DISABLE_PIP_VERSION_CHECK='1')

            def give(self, path):
                if self.uid is None: return
                os.lchown(path, self.uid, self.uid)
                for base, dirs, files in os.walk(path):
                    for name in dirs + files: os.lchown(os.path.join(base, name), self.uid, self.uid)

            def __call__(self, cmd, cwd, stdin=None, merge=True):
                who = {} if self.uid is None else dict(user=self.uid, group=self.uid, extra_groups=[])
                # Output goes to a file, not a pipe: a process the code leaves behind cannot hold the check open.
                with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as given:
                    given.write((stdin or '').encode()); given.seek(0)
                    p = subprocess.Popen(cmd, cwd=cwd, env=self.env, stdin=given, stdout=out, stderr=subprocess.STDOUT if merge else None, start_new_session=True, **who)
                    try: code = p.wait(TIMEOUT)
                    except subprocess.TimeoutExpired: code = -1
                    self.end(p)
                    size = out.seek(0, 2); out.seek(max(0, size - 200000))
                    text = out.read().decode('utf-8', 'replace')
                sys.stdout.write(text); return code, text

            def end(self, p):
                try: os.killpg(p.pid, signal.SIGKILL)
                except OSError: pass
                if self.uid is not None:
                    for _ in range(20):
                        left = list(owned_by(self.uid))
                        for pid in left:
                            try: os.kill(pid, signal.SIGKILL)
                            except OSError: pass
                        if not left: break
                p.wait()

        def prepare(root, files, venv, run, failures):
            """The interpreter the skill runs in: this one, or a virtual environment with its requirements."""
            reqs, pytest = [f for f in ('requirements.txt', 'requirements-dev.txt', 'requirements-test.txt') if f in files], has_pytest_config(root, files)
            vendor_dir = os.path.join(root, 'vendor')
            if os.path.isdir(vendor_dir): run.env['PYTHONPATH'] = vendor_dir
            if not (reqs or pytest): return sys.executable, pytest
            os.makedirs(venv, exist_ok=True); run.give(venv)
            if run([sys.executable, '-m', 'venv', '--clear', venv], root)[0] != 0: failures.append('build: could not create a virtual environment'); return None, pytest
            python = os.path.join(venv, 'bin', 'python')
            for req in reqs:
                if run([python, '-m', 'pip', 'install', '-q', '-r', req], root)[0] != 0: failures.append('build: pip could not install %s' % req); return None, pytest
            if pytest and run([python, '-m', 'pip', 'install', '-q', 'pytest'], root)[0] != 0: failures.append('build: pip could not install pytest'); return None, pytest
            return python, pytest

        def run_tests(root, python, pytest, run, failures):
            code, out = run([python, '-m', 'unittest', 'discover', '-v'], root)
            ran = re.search(r'^Ran (\d+) tests?', out, re.MULTILINE)
            if ran is None or int(ran.group(1)) == 0:
                if not pytest: failures.append('tests: no tests found (unittest discovers test*.py files in importable folders)')
            elif code != 0: failures.append('tests: python -m unittest discover failed (%s)' % summary(out))
            if pytest:
                code, out = run([python, '-m', 'pytest', '-q', '--ignore=vendor'], root)
                if code == 5: failures.append('tests: pytest is configured but collected no tests')
                elif code != 0: failures.append('tests: pytest failed (%s)' % summary(out))

        HARNESS = r"""
        import importlib.util, json, os, sys, traceback
        given = json.load(sys.stdin); real_out = os.fdopen(os.dup(1), 'w'); os.dup2(2, 1)
        def say(ok, message, detail=''):
            real_out.write('\n' + json.dumps({'ok': ok, 'message': message, 'detail': str(detail)[-400:]}) + '\n'); real_out.flush(); os._exit(0)
        root, entry = os.getcwd(), given['entry']; sys.path.insert(0, root); module = entry.replace('.', '/')
        path = next((p for p in (entry, module + '.py', module + '/__init__.py') if os.path.isfile(p)), None)
        if path is None: say(False, 'entry %s is not a file or module' % entry)
        try:
            spec = importlib.util.spec_from_file_location('skill_entry', os.path.join(root, path), submodule_search_locations=[os.path.join(root, module)] if path.endswith('__init__.py') else None)
            mod = importlib.util.module_from_spec(spec); sys.modules['skill_entry'] = mod; spec.loader.exec_module(mod)
            tools = mod.tools()
        except BaseException: say(False, 'the skill could not be loaded', traceback.format_exc())
        if not isinstance(tools, list) or not tools or any(not isinstance(t, dict) for t in tools): say(False, 'tools() must return a list of dicts', type(tools).__name__)
        missing = [n for n in given['parallel'] if n not in [t.get('name') for t in tools]]
        if missing: say(False, 'parallelTools names a tool the skill does not have', ', '.join(missing))
        if not given['smoke']: say(True, '')
        action = given['action']; wanted = {action, action.replace('-', '_'), action.replace('_', '-')}
        tool = next((t for t in tools if t.get('name') in wanted), None)
        if tool is None or not callable(tool.get('handler')): say(False, 'smoke action %s is not a tool' % action, 'tools: ' + ', '.join(str(t.get('name')) for t in tools))
        try: out = tool['handler'](given['input'], {'dryRun': True, 'smoke': True, 'caller': {}})
        except BaseException: say(False, 'the smoke action raised', traceback.format_exc())
        say(isinstance(out, str) and not out.startswith('error:'), 'the smoke action did not pass', '' if out is None else out)
        """

        def dry_run(root, python, manifest, run, failures):
            smoke = manifest.get('smoke') or {}
            parallel = [str(n) for n in manifest.get('parallelTools') or []]
            if smoke.get('dryRun') is not True and not parallel: return
            given = json.dumps({'smoke': smoke.get('dryRun') is True, 'parallel': parallel, 'entry': str(manifest.get('entry', '')), 'action': str(smoke.get('action', '')), 'input': smoke.get('input') or {}})
            _, out = run([python, '-c', HARNESS], root, given, merge=False)
            try: said = json.loads(out.strip().splitlines()[-1])
            except Exception: said = {}
            if not isinstance(said, dict): said = {}
            if said.get('ok') is not True:
                detail = ' '.join(str(said.get('detail', '')).split())[-160:]
                failures.append('dry run: %s%s' % (str(said.get('message', 'it ended without a result'))[:120], ' (%s)' % detail if detail else ''))

        def summary(out):
            for line in reversed(out.strip().splitlines()):
                s = line.strip()
                if s.startswith('FAILED') or ' failed' in s or s.startswith('ERROR'): return s[:120]
            return 'see the check log'

        def result(failures):
            shown = failures[:MAX_FAILURES]
            while True:
                more = len(failures) - len(shown)
                items = shown + (['... and %d more (see the check log)' % more] if more else [])
                out = json.dumps({'passed': not failures, 'failures': items}, separators=(',', ':'))
                if len(out) <= MAX_RESULT_CHARS or not shown: return out
                shown = shown[:-1]

        def main():
            ap = argparse.ArgumentParser()
            ap.add_argument('--dir', default='.')
            ap.add_argument('--manifest-b64', default=os.environ.get('SKILL_MANIFEST_B64', ''))
            ap.add_argument('--work', default='/tmp/skill-test')
            ap.add_argument('--user', type=int, default=None)
            ap.add_argument('--out', default='')
            args = ap.parse_args()
            root, failures = os.path.abspath(args.dir), []
            try: manifest = json.loads(base64.b64decode(args.manifest_b64).decode('utf-8'))
            except Exception: manifest = None
            if sys.version_info < (3, 11): failures.append('tests: Python 3.11 or later is required (the check ran %d.%d)' % sys.version_info[:2])
            elif not isinstance(manifest, dict): failures.append('manifest: the registered manifest was not passed to the check')
            elif not os.path.isdir(root): failures.append('source: the skill folder does not exist at this commit')
            else:
                home = os.path.join(args.work, 'home'); os.makedirs(home, exist_ok=True)
                run = Runner(args.user, home); run.give(root); run.give(home)
                files = rel_files(root)
                python, pytest = prepare(root, files, os.path.join(home, 'venv'), run, failures)
                if python:
                    run_tests(root, python, pytest, run, failures)
                    dry_run(root, python, manifest, run, failures)
            out = result(failures)
            for f in failures: print('SKILL CHECK FAILED: ' + f)
            print('SKILL_TEST_RESULT=' + out)
            if args.out:
                with open(args.out, 'w') as f: f.write(out)

        if __name__ == '__main__':
            main()
        PY
  build:
    on-failure: ABORT
    commands:
      - |
        SKILL_TEST_RESULT='{"passed":false,"failures":["checks: the tests did not run"]}'
        # The build image keeps its interpreters under /root; the unprivileged user has to reach them.
        chmod a+x /root 2>/dev/null || true
        mkdir -p /tmp/skill-test/skill
        if curl -fsS -o /tmp/skill-source.tar.gz "$SOURCE_URL" && tar -xzf /tmp/skill-source.tar.gz -C /tmp/skill-test/skill; then
          # The result goes where only this script can write.
          rm -rf /tmp/skill-result && mkdir -m 700 /tmp/skill-result
          python3 /tmp/skill_test.py --dir /tmp/skill-test/skill --work /tmp/skill-test --user 65534 --out /tmp/skill-result/result.json || true
          if [ -s /tmp/skill-result/result.json ]; then SKILL_TEST_RESULT="$(cat /tmp/skill-result/result.json)"; fi
        else
          SKILL_TEST_RESULT='{"passed":false,"failures":["source: the test stage could not read the source"]}'
        fi
        export SKILL_TEST_RESULT
        echo "SKILL_TEST_RESULT=$SKILL_TEST_RESULT"
EOF
  }
}
