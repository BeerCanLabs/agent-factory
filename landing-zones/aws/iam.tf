data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.account_id]
    }
  }
}

# Execution roles: used by ECS itself to pull images and inject each task definition's `secrets`. Task code never receives
# these credentials. P3 (GAP-482): three, so none reads more than its tasks declare. `execution` starts the platform
# services and is passed by Terraform only; `agent_execution` starts the agents this module defines; `addon_execution`
# starts add-ons, which hold no secret (AS4). Agents registered through the API get a role each (AgentExecutionRole-*),
# bounded by agent_role_boundary below.
resource "aws_iam_role" "execution" {
  name               = "${local.name}-exec"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "execution_secrets" {
  name = "inject-factory-secrets"
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [{ Sid = "InjectPlatformSecrets", Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = local.platform_task_secret_arns }],
      # #939: the first-run setup code is for account admins only; no task ever gets it injected.
      [{ Sid = "NeverReadSetupCode", Effect = "Deny", Action = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"], Resource = local.setup_code_arn }],
      # E4: runtime-added system credentials are read only by the gatekeeper-egress's task role, never injected by ECS.
      [local.runtime_secret_statements.execution_deny],
      # The agent source token and optional Buzz invite code may live outside the factory prefix; ECS injects them at launch.
      var.agent_source_token_secret_arn == "" ? [] : [{ Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = var.agent_source_token_secret_arn }],
      var.buzz_invite_code_secret_arn == "" ? [] : [{ Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = var.buzz_invite_code_secret_arn }],
      # Cloudflare Tunnel token: installer-written Secrets Manager secret; ECS injects it into the cloudflared sidecar.
      var.cloudflare_tunnel_token_secret_arn == "" ? [] : [{ Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = var.cloudflare_tunnel_token_secret_arn }],
    )
  })
}

resource "aws_iam_role" "agent_execution" {
  name               = "${local.name}-agent-exec"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "agent_execution" {
  role       = aws_iam_role.agent_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "agent_execution_secrets" {
  name = "inject-agent-secrets"
  role = aws_iam_role.agent_execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "InjectAgentSecrets", Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = "${local.secret_arn}/*" },
      {
        Sid      = "NeverReadFactorySecrets"
        Effect   = "Deny"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"]
        Resource = concat(local.platform_secret_arns, local.provider_secret_arns, local.keymaster_grant_arns, local.keymaster_app_arns, [local.setup_code_arn, local.runtime_secret_arns])
      },
      # GAP-555: the control plane alone checks webhook signatures, so no agent is ever given a signing secret (S1).
      { Sid = "NeverReadWebhookSigning", Effect = "Deny", Action = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"], Resource = "${local.secret_arn}/WEBHOOK_SIGNING_*" },
    ]
  })
}

resource "aws_iam_role" "addon_execution" {
  count              = local.addons_on ? 1 : 0
  name               = "${local.name}-addon-exec"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "addon_execution" {
  count      = local.addons_on ? 1 : 0
  role       = aws_iam_role.addon_execution[0].name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

locals {
  # P3 (GAP-482): the platform's own secrets, by name (`-??????` is the suffix AWS appends to a secret's ARN).
  # ECHO_WEBHOOK_SECRET is left out: it is made for the example agent, which declares and receives it.
  # FACTORY_RUN_TOKEN_KEY, GATEKEEPER_INGRESS_OPERATOR_TOKEN and GATEKEEPER_EGRESS_TOKEN are left over in older installs; nothing uses them.
  platform_secret_names = concat(tolist(setsubtract(local.platform_keys, ["ECHO_WEBHOOK_SECRET"])), ["FACTORY_RUN_TOKEN_KEY", "GATEKEEPER_INGRESS_OPERATOR_TOKEN", "GATEKEEPER_EGRESS_TOKEN", "BREAK_GLASS_KEY", "SETUP_CODE_DIGEST", "CLOUDFLARE_TUNNEL_TOKEN", "FACTORY_TOKENS"])
  # The operator-named platform secrets, which may live outside the factory prefix.
  platform_named_secret_arns = distinct(compact([var.agent_source_token_secret_arn, var.buzz_invite_code_secret_arn, var.cloudflare_tunnel_token_secret_arn]))
  # Never readable by an agent's or add-on's start-up identity, nor by the gatekeeper-egress.
  platform_secret_arns = concat([for n in local.platform_secret_names : "${local.secret_arn}/${n}-??????"], ["${local.secret_arn}/FACTORY_KEY_*"], local.platform_named_secret_arns)
  # What the platform services' task definitions declare (ecs.tf); the operator-named ones have their own statements above.
  platform_task_secret_arns = concat([for n in ["FACTORY_TOKEN", "GATEKEEPER_INGRESS_TOKEN", "FACTORY_CALLBACK_SIGNING_KEY"] : "${local.secret_arn}/${n}-??????"], ["${local.secret_arn}/FACTORY_KEY_*"])

  feature_route_catalog_default = "[{\"id\":\"discord\",\"kind\":\"http\",\"upstream\":\"https://discord.com/api/v10\",\"credential\":{\"secret\":\"{agent}_DISCORD_BOT_TOKEN\",\"header\":\"authorization\",\"format\":\"Bot {}\"},\"stripSignInLinks\":true,\"maxContentChars\":2000},{\"id\":\"notion\",\"kind\":\"http\",\"upstream\":\"https://api.notion.com\",\"credential\":{\"secret\":\"NOTION_API_KEY\",\"header\":\"authorization\",\"format\":\"Bearer {}\"}},{\"id\":\"google-calendar\",\"kind\":\"http\",\"upstream\":\"https://www.googleapis.com/calendar/v3\",\"connection\":\"google\"},{\"id\":\"google-oauth\",\"kind\":\"http\",\"upstream\":\"https://oauth2.googleapis.com\"},{\"id\":\"google-gmail\",\"kind\":\"http\",\"upstream\":\"https://gmail.googleapis.com\",\"connection\":\"google\"},{\"id\":\"google-drive\",\"kind\":\"http\",\"upstream\":\"https://www.googleapis.com/drive/v3\",\"connection\":\"google\"},{\"id\":\"google-drive-upload\",\"kind\":\"http\",\"upstream\":\"https://www.googleapis.com/upload/drive/v3\",\"connection\":\"google\"},{\"id\":\"google-health\",\"kind\":\"http\",\"upstream\":\"https://health.googleapis.com\",\"connection\":\"google\",\"scopes\":[\"https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly\",\"https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly\",\"https://www.googleapis.com/auth/googlehealth.sleep.readonly\"]},{\"id\":\"google-storage\",\"kind\":\"http\",\"upstream\":\"https://storage.googleapis.com\",\"connection\":\"google-service-account\",\"scopes\":[\"https://www.googleapis.com/auth/devstorage.read_write\"]},{\"id\":\"github\",\"kind\":\"http\",\"upstream\":\"https://api.github.com\",\"credential\":{\"secret\":\"{agent}_GITHUB_TOKEN\",\"header\":\"authorization\",\"format\":\"Bearer {}\",\"fallback\":false}},{\"id\":\"motion\",\"kind\":\"http\",\"upstream\":\"https://api.usemotion.com/v1\",\"credential\":{\"secret\":\"MOTION_API_KEY\",\"header\":\"x-api-key\"}},{\"id\":\"linkedin\",\"kind\":\"http\",\"upstream\":\"https://api.linkedin.com\",\"connection\":\"linkedin\",\"hold\":{\"methods\":[\"POST\",\"PUT\",\"PATCH\",\"DELETE\"],\"preview\":\"linkedin-post\"},\"oauth\":{\"kind\":\"oauth-user\",\"authUrl\":\"https://www.linkedin.com/oauth/v2/authorization\",\"tokenUrl\":\"https://www.linkedin.com/oauth/v2/accessToken\",\"clientSecret\":\"LINKEDIN_OAUTH_CLIENT\",\"authParams\":{},\"refresh\":false}},{\"id\":\"google\",\"name\":\"Google (OAuth)\",\"kind\":\"http\",\"upstream\":\"https://accounts.google.com\",\"oauth\":{\"kind\":\"oauth-user\",\"authUrl\":\"https://accounts.google.com/o/oauth2/v2/auth\",\"tokenUrl\":\"https://oauth2.googleapis.com/token\",\"clientSecret\":\"GOOGLE_OAUTH_CLIENT\",\"authParams\":{\"access_type\":\"offline\",\"prompt\":\"consent\",\"include_granted_scopes\":\"true\"}}},{\"id\":\"google-service-account\",\"name\":\"Google service account\",\"kind\":\"http\",\"upstream\":\"https://oauth2.googleapis.com\",\"oauth\":{\"kind\":\"jwt-bearer\",\"tokenUrl\":\"https://oauth2.googleapis.com/token\",\"keySecret\":\"GOOGLE_SERVICE_ACCOUNT\",\"defaultScopes\":[\"https://www.googleapis.com/auth/devstorage.read_write\"]}}]"
  # By name, not by resource: the Keymaster creates these secrets (K5). `-??????` is the suffix AWS appends to
  # a secret's ARN, so NOTION_API_KEY never also matches NOTION_API_KEY_OTHER.
  # Gatekeeper-held secrets: the public defaults plus deployment-specific ones (TSK-045), until TSK-071.
  held_secret_names = distinct(concat(var.provider_secret_names, var.extra_provider_secret_names))
  # GAP-068 migration: the routes the control plane imports once as systems (never given to the gatekeeper-egress).
  systems_import       = jsonencode(concat(jsondecode(var.systems_import), jsondecode(var.extra_gatekeeper_egress_routes)))
  provider_secret_arns = [for n in local.held_secret_names : "${local.secret_arn}/${n}-??????"]
  # Gatekeeper-egress routes from variables (model routes only per E10; non-model routes are resolved dynamically via Control Plane)
  gatekeeper_egress_routes = var.gatekeeper_egress_routes
  # S19: the allowlist (what the gatekeeper-egress task receives) follows the enabled features. Each feature adds only
  # routes from the built-in feature_route_catalog_default (or a same-id systems_import override), never a new host; a disabled feature adds nothing. With every feature off the value is
  # gatekeeper_egress_routes unchanged, byte for byte, so default mode is unchanged. Hosts of any other feature are
  # unsupported behind the gatekeeper-egress in island placement until a route is added here (README, island egress).
  feature_route_ids = {
    discord = ["discord"]
    github  = ["github"]
    google  = ["google", "google-oauth"]
  }
  enabled_features = concat(
    var.enable_discord_egress ? ["discord"] : [],
    var.enable_github_egress ? ["github"] : [],
    distinct(var.signin_egress_providers),
  )
  # Filtered from the route catalog by id, so each route matches it exactly and no host the catalog does not list can appear.
  feature_route_id_set = toset(flatten([for f in local.enabled_features : local.feature_route_ids[f]]))
  # The catalog the feature flags draw from is built in, so an empty systems_import (the default) does not drop the egress
  # routes of an enabled feature. A route in systems_import with the same id replaces the built-in one.
  feature_route_catalog = concat(
    [for r in jsondecode(local.feature_route_catalog_default) : r if !contains([for s in jsondecode(var.systems_import) : s.id], r.id)],
    jsondecode(var.systems_import),
  )
  feature_routes              = [for r in local.feature_route_catalog : r if contains(local.feature_route_id_set, r.id)]
  gatekeeper_egress_allowlist = length(local.feature_routes) == 0 ? local.gatekeeper_egress_routes : jsonencode(concat(jsondecode(local.gatekeeper_egress_routes), local.feature_routes))
  # §6.11 K1/K3, §6.9 M5: OAuth grants (connections/*), factory subscription grants (shared/<provider>/subscription/*),
  # and personal Owner BYOM subscription grants (users/<principalKey>/<provider>/subscription/*) and the app credentials
  # they depend on. Only the control plane's Keymaster reads or writes them (KeymasterGrantStore); the gatekeeper-egress
  # asks the control plane for access tokens and is explicitly denied access (NeverKeymasterGrants).
  keymaster_grant_arns = [
    "${local.secret_arn}/connections/*",
    "${local.secret_arn}/shared/*/subscription/*",
    "${local.secret_arn}/users/*",
  ]
  # Legacy app-credential names (migrated providers), then the Keymaster-named entries for every provider (K5.1, TSK-067).
  keymaster_app_arns = ["${local.secret_arn}/GOOGLE_OAUTH_CLIENT*", "${local.secret_arn}/GOOGLE_SERVICE_ACCOUNT*", "${local.secret_arn}/LINKEDIN_OAUTH_CLIENT*", "${local.secret_arn}/shared/*/oauth-client-??????", "${local.secret_arn}/shared/*/service-account-key-??????"]
  telemetry_statement = {
    Sid      = "OtelToCloudWatch"
    Effect   = "Allow"
    Action   = ["cloudwatch:PutMetricData", "logs:PutLogEvents", "logs:CreateLogStream", "logs:CreateLogGroup", "logs:DescribeLogStreams"]
    Resource = "*"
  }
}

# ---- control plane ---------------------------------------------------------------------------

resource "aws_iam_role" "control_plane" {
  name               = "${local.name}-control-plane"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy" "control_plane" {
  name = "control-plane"
  role = aws_iam_role.control_plane.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Property Manager refuses agent subnets whose route table has an IGW or NAT route (private network).
        Sid      = "CheckAgentSubnetRoutes"
        Effect   = "Allow"
        Action   = ["ec2:DescribeRouteTables", "ec2:DescribeSubnets"]
        Resource = "*"
      },
      {
        Sid    = "StartOnlyAgentTasks"
        Effect = "Allow"
        Action = ["ecs:RunTask"]
        Resource = [
          "arn:aws:ecs:${var.aws_region}:${var.account_id}:task-definition/${local.name}-agent-*",
          "arn:aws:ecs:${var.aws_region}:${var.account_id}:task-definition/agent-*"
        ]
        Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.factory.arn } }
      },
      {
        Effect    = "Allow"
        Action    = ["ecs:StopTask", "ecs:DescribeTasks"]
        Resource  = "*"
        Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.factory.arn } }
      },
      {
        # GAP-320 (#587): GetLogEvents is a log-stream action, so `:*` is this group's streams, not `"*"`.
        Sid      = "ReadAgentRunLogs"
        Effect   = "Allow"
        Action   = ["logs:GetLogEvents"]
        Resource = "${aws_cloudwatch_log_group.factory.arn}:*"
      },
      {
        Effect = "Allow"
        Action = ["iam:PassRole"]
        Resource = concat([aws_iam_role.agent_execution.arn], [for r in aws_iam_role.agent : r.arn], [
          "arn:aws:iam::${var.account_id}:role/factory-agent-exec-*",
          "arn:aws:iam::${var.account_id}:role/factory-agent-task-*"
        ])
      },
      {
        Sid      = "PreFlightReadsCartridgeSecrets"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = "${local.secret_arn}/*"
      },
      {
        Sid      = "KeymasterGrantStore"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue", "secretsmanager:CreateSecret", "secretsmanager:DescribeSecret"]
        Resource = concat(local.keymaster_grant_arns, local.keymaster_app_arns)
      },
      {
        # #606: rotating service:break-glass writes that one existing secret (PutSecretValue only, no CreateSecret).
        # Applied by ops after merge; until then the control plane refuses the rotation (409) when the id is unset.
        Sid      = "BreakGlassKeyWrite"
        Effect   = "Allow"
        Action   = ["secretsmanager:PutSecretValue"]
        Resource = "${local.secret_arn}/BREAK_GLASS_KEY-??????"
      },
      # K5: owners supply an agent's static secrets through the Keymaster (write-only). Gatekeeper-held provider
      # keys stay unreadable: NeverReadProviderKeys below denies reading them. E4: the reserved runtime-secret prefix
      # also has its own write-only grant below, and NeverReadRuntimeSecrets denies reading it.
      local.runtime_secret_statements.keymaster_agent_secrets,
      # E4: systems added at runtime keep their credential under the reserved prefix. The control plane writes it
      # (write-only) and the Deny below keeps it from ever reading one back.
      local.runtime_secret_statements.control_plane_write,
      {
        # K5.2: which credentials exist, in one metadata call per scan (names and version stages, never values), so
        # checking outstanding credentials does not cost one call per secret (GAP-056). ListSecrets has no resource scope.
        Sid      = "KeymasterListSecretNames"
        Effect   = "Allow"
        Action   = ["secretsmanager:ListSecrets"]
        Resource = "*"
      },
      {
        # The Keymaster (in the control plane) creates and writes gatekeeper-held keys (K5) but never reads them (S1).
        Sid      = "NeverReadProviderKeys"
        Effect   = "Deny"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"]
        Resource = local.provider_secret_arns
      },
      {
        # Removing an API-key provider deletes that provider's stored key. DeleteSecret does not return the value (S1).
        Sid      = "DeleteProviderKeys"
        Effect   = "Allow"
        Action   = ["secretsmanager:DeleteSecret"]
        Resource = local.provider_secret_arns
      },
      # E4: explicit, so the broad PreFlightReadsCartridgeSecrets allow above cannot reach the reserved prefix.
      local.runtime_secret_statements.control_plane_deny,
      {
        # #939: the control plane checks the first-run setup code against SETUP_CODE_DIGEST only. It never reads the
        # code, and it can write neither secret, so nothing inside the factory can mint its own setup code.
        Sid      = "NeverReadSetupCode"
        Effect   = "Deny"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"]
        Resource = local.setup_code_arn
      },
      {
        Sid      = "NeverWriteSetupCode"
        Effect   = "Deny"
        Action   = ["secretsmanager:PutSecretValue", "secretsmanager:CreateSecret", "secretsmanager:UpdateSecret", "secretsmanager:UpdateSecretVersionStage", "secretsmanager:RestoreSecret", "secretsmanager:DeleteSecret", "secretsmanager:PutResourcePolicy", "secretsmanager:DeleteResourcePolicy"]
        Resource = [local.setup_code_arn, local.setup_code_digest_arn]
      },
      {
        Sid      = "LedgerWormAppendOnly"
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:PutObjectRetention", "s3:GetObject", "s3:ListBucket"]
        Resource = [aws_s3_bucket.ledger_worm.arn, "${aws_s3_bucket.ledger_worm.arn}/*"]
      },
      {
        # §6.14 SK3: the configuration store reads every version on start (sync) and writes new versions. Versions are
        # immutable, and restore is an operator action on the versioned bucket.
        Sid      = "ConfigStoreList"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = aws_s3_bucket.config.arn
      },
      {
        Sid      = "ConfigStoreReadWrite"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject"]
        Resource = "${aws_s3_bucket.config.arn}/*"
      },
      {
        # GAP-060: removing an agent's configuration records (orphans, purged agents) is `s3 rm --recursive` of its
        # prefix. The bucket is versioned, so a plain DeleteObject only adds a delete marker: every version stays
        # recoverable for the non-current retention period (R1). Objects only, never s3:DeleteObjectVersion.
        Sid      = "ConfigStoreRemove"
        Effect   = "Allow"
        Action   = ["s3:DeleteObject"]
        Resource = "${aws_s3_bucket.config.arn}/*"
      },
      {
        # §6.14 SK1, A21: content-addressed package store for uploaded skill packages.
        Sid      = "SkillPackagesStoreList"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = aws_s3_bucket.skill_packages.arn
      },
      {
        Sid      = "SkillPackagesStoreReadWrite"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.skill_packages.arn}/*"
      },
      {
        Effect   = "Allow"
        Action   = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
        Resource = [aws_efs_file_system.ledger.arn, aws_efs_access_point.ledger.arn]
      },
      {
        Sid      = "PublishFactoryEvents"
        Effect   = "Allow"
        Action   = ["events:PutEvents"]
        Resource = aws_cloudwatch_event_bus.factory.arn
      },
      {
        Sid      = "QueueTriggers"
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = "arn:aws:sqs:${var.aws_region}:${var.account_id}:${local.name}-*"
      },
      {
        Sid      = "AssumeAccountantRole"
        Effect   = "Allow"
        Action   = ["sts:AssumeRole"]
        Resource = [aws_iam_role.accountant.arn, aws_iam_role.memory_access.arn]
      },
      local.telemetry_statement,
    ]
  })
}

# §6.15 Accountant: read-only Cost Explorer, ECS inventory, and the Data Export prefix (issue #457).
# The control plane assumes this role; agents never hold credentials or reach Cost Explorer or the export bucket.
# Cost Explorer has no resource-level ARN, so that one statement stays on "*". Everything else names one bucket or one cluster.
resource "aws_iam_role" "accountant" {
  name = "${local.name}-accountant"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          AWS = aws_iam_role.control_plane.arn
        }
        Action = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy" "accountant" {
  name = "accountant"
  role = aws_iam_role.accountant.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "CostExplorerReadOnly"
        Effect = "Allow"
        Action = [
          "ce:GetCostAndUsage",
          "ce:GetCostForecast",
          "ce:GetDimensionValues",
        ]
        Resource = "*"
      },
      {
        Sid    = "EcsInventoryReadOnly"
        Effect = "Allow"
        Action = [
          "ecs:ListServices",
          "ecs:DescribeServices",
          "ecs:ListTasks",
          "ecs:DescribeTasks",
        ]
        Resource = "*"
        Condition = {
          ArnEquals = {
            "ecs:cluster" = aws_ecs_cluster.factory.arn
          }
        }
      },
      {
        # List only the export prefix. The bucket itself is not readable outside exports/.
        Sid      = "DataExportList"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = aws_s3_bucket.data_exports.arn
        Condition = {
          StringLike = {
            "s3:prefix" = ["exports/", "exports/*"]
          }
        }
      },
      {
        Sid      = "DataExportRead"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${aws_s3_bucket.data_exports.arn}/exports/*"
      },
      {
        # AC2: default deny already blocks every other action. This statement is the review of the ones that must stay impossible.
        Sid    = "NeverModifyBillingPaymentsOrResources"
        Effect = "Deny"
        Action = [
          "bcm-data-exports:*",
          "billing:*",
          "payments:*",
          "invoicing:*",
          "tax:*",
          "aws-portal:ModifyAccount",
          "aws-portal:ModifyBilling",
          "aws-portal:ModifyPaymentMethods",
          "budgets:ModifyBudget",
          "ce:Create*",
          "ce:Update*",
          "ce:Delete*",
          "s3:PutObject",
          "s3:DeleteObject",
          "s3:DeleteObjectVersion",
          "s3:PutBucketPolicy",
          "s3:DeleteBucket",
          "ecs:CreateService",
          "ecs:UpdateService",
          "ecs:DeleteService",
          "ecs:RegisterTaskDefinition",
          "ecs:DeregisterTaskDefinition",
          "ecs:RunTask",
          "ecs:StartTask",
          "ecs:StopTask",
          "ec2:RunInstances",
          "ec2:StartInstances",
          "ec2:StopInstances",
          "ec2:TerminateInstances",
          "iam:*",
          "sts:AssumeRole",
        ]
        Resource = "*"
      }
    ]
  })
}

# ---- console and Garrison ----------------------------------------------------------------------
# P3 (GAP-481): neither calls a cloud API, so each has an identity of its own with no rights. Attach nothing to them.

resource "aws_iam_role" "console" {
  name               = "${local.name}-console"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role" "garrison" {
  count              = local.garrison_on ? 1 : 0
  name               = "${local.name}-garrison"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

# ---- gatekeeper-egress ---------------------------------------------------------------------------------

resource "aws_iam_role" "gatekeeper_egress" {
  name               = "${local.name}-gatekeeper-egress"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy" "gatekeeper_egress" {
  name = "gatekeeper-egress"
  role = aws_iam_role.gatekeeper_egress.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "InjectProviderKeysOnly"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = concat(local.provider_secret_arns, ["${local.secret_arn}/*"])
      },
      {
        # P3 (GAP-482): the platform's own keys. ECS injects the ones this service uses at start, with the execution role.
        Sid      = "NeverReadPlatformSecrets"
        Effect   = "Deny"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"]
        Resource = local.platform_secret_arns
      },
      {
        Sid      = "NeverReadSetupCode"
        Effect   = "Deny"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"]
        Resource = local.setup_code_arn
      },
      {
        # §6.11 K1/K3, §6.9 M5: the gatekeeper-egress never reads OAuth grants, subscription grants (connections/*, shared/*/subscription/*, users/*), or app credentials; it gets short-lived tokens from the control plane.
        Sid      = "NeverKeymasterGrants"
        Effect   = "Deny"
        Action   = ["secretsmanager:*"]
        Resource = concat(local.keymaster_grant_arns, local.keymaster_app_arns)
      },
      {
        # Factory model API (§6.9): the gatekeeper-egress, never an agent, calls Bedrock. Converse is authorized by
        # bedrock:InvokeModel; cross-region inference profiles need both the profile and the foundation models.
        Sid    = "FactoryModelApiBedrock"
        Effect = "Allow"
        Action = ["bedrock:InvokeModel"]
        Resource = [
          "arn:aws:bedrock:*::foundation-model/*",
          "arn:aws:bedrock:*:${var.account_id}:inference-profile/*",
        ]
      },
      {
        # Epic #1002 item 17: the first-login "connect Bedrock" step lists the models this account can call and checks
        # each one's access, with this same identity. Read-only catalog calls; these actions support no resource scoping.
        Sid      = "FactoryModelCatalogBedrock"
        Effect   = "Allow"
        Action   = ["bedrock:ListFoundationModels", "bedrock:ListInferenceProfiles", "bedrock:GetFoundationModelAvailability"]
        Resource = "*"
      },
      local.telemetry_statement,
    ]
  })
}

# ---- agents: one role each, scoped to its own mind prefix ------------------------------------

resource "aws_iam_role" "agent" {
  for_each           = var.agents
  name               = "${local.name}-agent-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy" "agent" {
  for_each = var.agents
  name     = "own-mind-only"
  role     = aws_iam_role.agent[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"]
        Resource = "${aws_s3_bucket.mind.arn}/${each.key}/*"
      },
      {
        Effect    = "Allow"
        Action    = ["s3:ListBucket"]
        Resource  = aws_s3_bucket.mind.arn
        Condition = { StringLike = { "s3:prefix" = ["${each.key}/", "${each.key}/*"] } }
      },
    ]
  })
}

# RT9: the control plane assumes this role with a session policy that names one folder of the mind bucket, and gives the
# result to the container that works there (packages/property-manager/src/memory-access.ts). A team's folder is outside every
# agent's own grant, so this is the only way to it.
resource "aws_iam_role" "memory_access" {
  name                 = "${local.name}-memory-access"
  max_session_duration = 3600
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { AWS = aws_iam_role.control_plane.arn }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "memory_access" {
  name = "mind-objects"
  role = aws_iam_role.memory_access.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"]
        Resource = "${aws_s3_bucket.mind.arn}/*"
      },
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = aws_s3_bucket.mind.arn
      },
    ]
  })
}

# The most an agent role created by the control plane (packages/property-manager/src/aws/iam.ts) can ever do, whatever
# inline policy it is given: the union of what iam.ts grants. Task role: its own mind prefix (MindPersistenceAccess).
# Execution role: pull its image, write its logs (ECRAccess) and read its container secrets (SecretsAccess), never a
# gatekeeper-held one (S1). The control plane may create, write or pass an agent role only with this boundary on it, so
# a compromised control plane cannot mint an administrator (agent-factory #561).
resource "aws_iam_policy" "agent_role_boundary" {
  name        = "${local.name}-agent-role-boundary"
  description = "Permissions boundary of every AgentTaskRole-* and AgentExecutionRole-* (control-plane-paas-orchestration)."
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "PullImagesAndWriteLogs"
        Effect   = "Allow"
        Action   = ["ecr:GetAuthorizationToken", "ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage", "logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "*"
      },
      {
        Sid      = "ReadFactorySecrets"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = "${local.secret_arn}/*"
      },
      {
        Sid      = "NeverReadSetupCode"
        Effect   = "Deny"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"]
        Resource = local.setup_code_arn
      },
      {
        Sid      = "NeverReadProviderKeys"
        Effect   = "Deny"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"]
        Resource = local.provider_secret_arns
      },
      {
        # P3 (GAP-482): no agent role starts a task with one of the platform's own keys.
        Sid      = "NeverReadPlatformSecrets"
        Effect   = "Deny"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"]
        Resource = local.platform_secret_arns
      },
      # E4: no agent role, whatever inline policy it is given, reads or creates a runtime-added system's credential.
      local.runtime_secret_statements.boundary_deny,
      {
        # §6.11 K1/K3: OAuth, subscription grants and app credentials are read only by the control plane's Keymaster.
        Sid      = "NeverReadKeymasterGrants"
        Effect   = "Deny"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"]
        Resource = concat(local.keymaster_grant_arns, local.keymaster_app_arns)
      },
      {
        Sid      = "MindObjects"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"]
        Resource = "${aws_s3_bucket.mind.arn}/*"
      },
      {
        Sid      = "MindList"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = aws_s3_bucket.mind.arn
      },
    ]
  })
}

locals {
  # The only roles the control plane creates, writes and passes (iam.ts taskRoleName / executionRoleName).
  agent_role_arns = [
    "arn:aws:iam::${var.account_id}:role/AgentTaskRole-*",
    "arn:aws:iam::${var.account_id}:role/AgentExecutionRole-*",
  ]
  # The only CodeBuild projects the control plane starts and reads (codebuild.ts, skill-checker.ts).
  factory_build_project_arns = [
    aws_codebuild_project.factory_agent_builder.arn,
    aws_codebuild_project.factory_skills_builder.arn,
    aws_codebuild_project.factory_skill_checker.arn,
  ]
  # StartBuild overrides the control plane never sends. Any of them could turn a factory build into another job (its own
  # commands, role, source or image), so a request carrying one is refused (one statement per key: Null keys in one
  # block are ANDed).
  denied_build_overrides = [
    "codebuild:source.buildspec",
    "codebuild:source.location",
    "codebuild:serviceRole",
    "codebuild:environment.image",
    "codebuild:environment.privilegedMode",
  ]
}

# Extruded policy for Factory PaaS native deployments.
# This is a managed policy, not an inline one. All inline policies on a role share one 10240-byte limit, and
# control-plane plus this policy together exceed it. A managed policy has its own 6144-character limit and a role takes
# up to 10 attachments. Put any further large control plane policy here too, not inline.
# tests/iam_policy_size.tftest.hcl fails when the inline policies on a role exceed the shared limit.
resource "aws_iam_policy" "control_plane_paas" {
  name = "${local.name}-control-plane-paas-orchestration"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        # Neither action supports resource-level permissions (RegisterTaskDefinition) or needs them (metadata only).
        # Passing a role into a task definition still needs iam:PassRole below.
        Sid      = "RegisterAgentTaskDefinitions"
        Effect   = "Allow"
        Action   = ["ecs:RegisterTaskDefinition", "secretsmanager:DescribeSecret"]
        Resource = "*"
      },
      {
        # agent-factory #561: was iam:GetRole on "*"; KPF F6 (#607) adds iam:GetRolePolicy to verify inline MindPersistenceAccess.
        Sid      = "ReadAgentRoles"
        Effect   = "Allow"
        Action   = ["iam:GetRole", "iam:GetRolePolicy"]
        Resource = local.agent_role_arns
      },
      {
        # agent-factory #561: was iam:CreateRole and iam:PutRolePolicy on "*", which let the control plane write an
        # administrator policy onto any role, its own included. Now only agent roles, and only while they carry the
        # agent role boundary, so no policy written to them can grant more than the boundary.
        Sid       = "WriteAgentRolesWithinBoundary"
        Effect    = "Allow"
        Action    = ["iam:CreateRole", "iam:PutRolePolicy", "iam:PutRolePermissionsBoundary"]
        Resource  = local.agent_role_arns
        Condition = { StringEquals = { "iam:PermissionsBoundary" = aws_iam_policy.agent_role_boundary.arn } }
      },
      {
        # agent-factory #561: was iam:PassRole on "*". Agent roles go only into ECS task definitions.
        Sid       = "PassAgentRolesToEcsTasks"
        Effect    = "Allow"
        Action    = ["iam:PassRole"]
        Resource  = local.agent_role_arns
        Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      },
      {
        # agent-factory #561: was codebuild:StartBuild and BatchGetBuilds on "*", which reached every project in the
        # account. Now only the factory's own builders.
        Sid      = "StartFactoryBuilds"
        Effect   = "Allow"
        Action   = ["codebuild:StartBuild", "codebuild:BatchGetBuilds"]
        Resource = local.factory_build_project_arns
      },
      {
        # KPF F3 (#604): GetLogEvents is a log-stream action, so `:*` scopes only to the agent image builder projects' log groups.
        Sid      = "ReadAgentBuildLogs"
        Effect   = "Allow"
        Action   = ["logs:GetLogEvents"]
        Resource = [
          "arn:aws:logs:${var.aws_region}:${var.account_id}:log-group:/aws/codebuild/${aws_codebuild_project.factory_agent_builder.name}:*",
          "arn:aws:logs:${var.aws_region}:${var.account_id}:log-group:/aws/codebuild/${aws_codebuild_project.factory_skills_builder.name}:*",
        ]
      },
      ], [for k in local.denied_build_overrides : {
        Effect    = "Deny"
        Action    = ["codebuild:StartBuild"]
        Resource  = "*"
        Condition = { Null = { (k) = "false" } }
      }], [
      {
        # aws/iam.ts revokes an agent execution role's SecretsAccess when a redeploy no longer injects any secret
        # (its last one became gatekeeper-held, S1). aws/iam.ts names these roles AgentExecutionRole-<agent id>
        # (TSK-045: the old factory-agent-exec-* pattern matched no role it creates, so the revoke was AccessDenied).
        Effect   = "Allow"
        Action   = ["iam:DeleteRolePolicy"]
        Resource = "arn:aws:iam::${var.account_id}:role/AgentExecutionRole-*"
      },
      {
        # GAP-263: aws/iam.ts strips direct model access and stale mind policies from agent task roles only.
        Sid      = "RevokeAgentTaskRoleGrants"
        Effect   = "Allow"
        Action   = ["iam:DeleteRolePolicy", "iam:ListAttachedRolePolicies"]
        Resource = "arn:aws:iam::${var.account_id}:role/AgentTaskRole-*"
      },
      {
        # GAP-263: only the direct model-access policies (aws/iam.ts DIRECT_MODEL_MANAGED_POLICIES).
        Sid      = "DetachDirectModelPolicies"
        Effect   = "Allow"
        Action   = ["iam:DetachRolePolicy"]
        Resource = "arn:aws:iam::${var.account_id}:role/AgentTaskRole-*"
        Condition = {
          ArnEquals = {
            "iam:PolicyARN" = [
              "arn:aws:iam::${var.account_id}:policy/AgentBedrockModelInvocation",
              "arn:aws:iam::aws:policy/AmazonBedrockFullAccess",
              "arn:aws:iam::aws:policy/AmazonBedrockLimitedAccess",
            ]
          }
        }
      },
      {
        # GAP-263: roles with no record, and each task definition's MEMORY_PREFIX. Read-only; neither action supports
        # resource-level permissions, so "*" is the narrowest resource.
        Sid      = "ReadAgentIdentities"
        Effect   = "Allow"
        Action   = ["iam:ListRoles", "ecs:DescribeTaskDefinition"]
        Resource = "*"
      },
      {
        # GAP-263: is a prefix already holding data? Key names only, never a notebook's content.
        Sid      = "ListMindKeys"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = aws_s3_bucket.mind.arn
      },
      {
        # TSK-341 (GAP-250): teardown agent compute and IAM roles on POST /api/v1/registry/agents/:id/purge.
        Sid    = "PurgeAgentRoles"
        Effect = "Allow"
        Action = [
          "iam:ListRolePolicies",
          "iam:DeleteRolePolicy",
          "iam:ListAttachedRolePolicies",
          "iam:DetachRolePolicy",
          "iam:DeleteRole"
        ]
        Resource = [
          "arn:aws:iam::${var.account_id}:role/AgentTaskRole-*",
          "arn:aws:iam::${var.account_id}:role/AgentExecutionRole-*"
        ]
      },
      {
        # TSK-341: deregister active agent task definitions on purge. ecs:ListTaskDefinitions requires "*".
        Sid      = "ListTaskDefinitionsForPurge"
        Effect   = "Allow"
        Action   = ["ecs:ListTaskDefinitions"]
        Resource = "*"
      },
      {
        Sid    = "DeregisterAgentTaskDefinitions"
        Effect = "Allow"
        Action = ["ecs:DeregisterTaskDefinition"]
        Resource = [
          "arn:aws:ecs:${var.aws_region}:${var.account_id}:task-definition/agent-*",
          "arn:aws:ecs:${var.aws_region}:${var.account_id}:task-definition/${local.name}-agent-*"
        ]
      },
      {
        # TSK-341: delete dynamic agent image tags from ECR on purge.
        Sid    = "PurgeAgentEcrImages"
        Effect = "Allow"
        Action = [
          "ecr:ListImages",
          "ecr:BatchDeleteImage"
        ]
        Resource = aws_ecr_repository.dynamic_agents.arn
      }
    ])
  })
}

resource "aws_iam_role_policy_attachment" "control_plane_paas" {
  role       = aws_iam_role.control_plane.name
  policy_arn = aws_iam_policy.control_plane_paas.arn
}
