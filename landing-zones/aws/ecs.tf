resource "aws_ecs_cluster" "factory" {
  name = local.name
  setting {
    name  = "containerInsights"
    value = var.enable_container_insights ? "enabled" : "disabled"
  }
}

# Services that name a capacity provider (gatekeeper-egress without the outbound host, Garrison) need it on the cluster.
resource "aws_ecs_cluster_capacity_providers" "factory" {
  cluster_name       = aws_ecs_cluster.factory.name
  capacity_providers = ["FARGATE", "FARGATE_SPOT"]
}

# R5 (GAP-484): each image is Node, so its health check is one request from inside the container to a port that answers
# without credentials: the private probe ports of the control plane and console, and the gatekeepers' /healthz (neither is
# reachable from outside the VPC). ECS replaces a task that fails. The gatekeeper-egress answers from its last known routes
# while the control plane restarts, so a control-plane deploy does not fail its check.
locals {
  health_check = { for port, h in {
    # Ready 60 to 100 s after start, longer with a large ledger. 300 s is ECS's largest start period; 10 more failures at
    # 30 s make 600 s in all, the same as the service's grace period.
    "8089" = { retries = 10, startPeriod = 300 }
    "8081" = { retries = 5, startPeriod = 60 }
    "8090" = { retries = 5, startPeriod = 60 }
    "3001" = { retries = 5, startPeriod = 60 }
    } : port => merge(h, {
      command  = ["CMD", "node", "-e", "fetch('http://127.0.0.1:${port}/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
      interval = 30
      timeout  = 15
  }) }
}

# S10 (#376): gatekeepers authenticate with their service:<name> factory API keys (fk_, grants-backed) in
# factory/<env>/FACTORY_KEY_<NAME>; FACTORY_TOKENS is no longer read. On an existing deployment the S8 import minted them
# and they are looked up by name here, unchanged. The landing zone never creates them (K5): on a fresh install the
# installer does, passes their ARNs in service_key_secret_arns (so a plan-only run can plan before they exist), and sets
# seed_service_keys so the control plane registers their hashes as machine keys at startup (FACTORY_SEED_KEY_*).
locals {
  service_key_names = toset(["GATEKEEPER_INGRESS", "GATEKEEPER_EGRESS"])
  service_key_arn   = length(var.service_key_secret_arns) > 0 ? var.service_key_secret_arns : { for k, d in data.aws_secretsmanager_secret.service_key : k => d.arn }
}

data "aws_secretsmanager_secret" "service_key" {
  for_each = length(var.service_key_secret_arns) > 0 ? toset([]) : local.service_key_names
  name     = "factory/${var.environment}/FACTORY_KEY_${each.key}"
}

locals {
  log = { for svc in ["control-plane", "gatekeeper-egress", "gatekeeper-ingress", "otel", "agent"] : svc => {
    logDriver = "awslogs"
    options = {
      "awslogs-group"         = aws_cloudwatch_log_group.factory.name
      "awslogs-region"        = var.aws_region
      "awslogs-stream-prefix" = svc
    }
  } }

  # ADOT collector: receives OTLP from the service on localhost, emits CloudWatch EMF metrics.
  otel = {
    name             = "otel"
    image            = var.otel_collector_image
    essential        = false
    command          = ["--config=/etc/ecs/ecs-default-config.yaml"]
    logConfiguration = local.log["otel"]
  }
  otel_env = [{ name = "OTEL_EXPORTER_OTLP_ENDPOINT", value = "http://localhost:4318" }]

  secret = local.platform_key_arn

  # A2 (GAP-483): run tokens are signed with the control plane's private key. One entry for both services, so they always
  # agree on the kind: only this kind is accepted.
  run_token_alg_env = { name = "FACTORY_RUN_TOKEN_ALG", value = "ES256" }

  # Cloudflare's proxy and then the load balancer each add an address: 2. A load balancer alone, or the Cloudflare tunnel
  # (which has no load balancer behind it), adds one. With both a tunnel and a load balancer it is 1: a value too high for
  # one path lets a caller there choose its own address, and one too low only makes callers share a limit.
  trusted_proxy_count = var.ingress_mode == "cloudflare" && local.alb_enabled && !var.enable_cloudflare_tunnel ? 2 : 1

  agent_task_map = join(",", [for id, _ in local.agent_images : "${id}:${local.name}-agent-${id}"])
}

# ---- control plane: the only ledger writer ---------------------------------------------------

resource "aws_ecs_task_definition" "control_plane" {
  count                    = local.images_ready ? 1 : 0
  family                   = "${local.name}-control-plane"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(var.control_plane_cpu)
  memory                   = tostring(var.control_plane_memory)
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.control_plane.arn

  lifecycle {
    # Fargate CPU/memory pairs (MiB): an invalid pair fails at plan, not when ECS rejects the task definition.
    precondition {
      condition = (
        var.control_plane_cpu == 256 ? contains([512, 1024, 2048], var.control_plane_memory) :
        var.control_plane_cpu == 512 ? var.control_plane_memory >= 1024 && var.control_plane_memory <= 4096 && var.control_plane_memory % 1024 == 0 :
        var.control_plane_cpu == 1024 ? var.control_plane_memory >= 2048 && var.control_plane_memory <= 8192 && var.control_plane_memory % 1024 == 0 :
        var.control_plane_cpu == 2048 ? var.control_plane_memory >= 4096 && var.control_plane_memory <= 16384 && var.control_plane_memory % 1024 == 0 :
        var.control_plane_cpu == 4096 ? var.control_plane_memory >= 8192 && var.control_plane_memory <= 30720 && var.control_plane_memory % 1024 == 0 :
        var.control_plane_cpu == 8192 ? var.control_plane_memory >= 16384 && var.control_plane_memory <= 61440 && var.control_plane_memory % 4096 == 0 :
        var.control_plane_memory >= 32768 && var.control_plane_memory <= 122880 && var.control_plane_memory % 8192 == 0
      )
      error_message = "control_plane_memory is not a valid Fargate memory size for control_plane_cpu."
    }
  }

  volume {
    name = "data"
    efs_volume_configuration {
      file_system_id     = aws_efs_file_system.ledger.id
      transit_encryption = "ENABLED"
      authorization_config {
        access_point_id = aws_efs_access_point.ledger.id
        iam             = "ENABLED"
      }
    }
  }

  container_definitions = jsonencode([
    {
      name         = "control-plane"
      image        = var.control_plane_image
      essential    = true
      portMappings = [{ containerPort = 8088 }, { containerPort = 8089 }]
      healthCheck  = local.health_check["8089"]
      environment = concat(local.otel_env, [
        { name = "PORT", value = "8088" },
        { name = "FACTORY_INTERNAL_HEALTH_PORT", value = "8089" },
        { name = "AGENTS_ROOT", value = "/app/agents" },
        { name = "AWS_ACCOUNT_ID", value = var.account_id },
        { name = "FACTORY_OIDC_ISSUER", value = var.oidc_issuer },
        { name = "FACTORY_OIDC_AUDIENCE", value = var.oidc_audience },
        { name = "FACTORY_OIDC_ROLES_CLAIM", value = var.oidc_roles_claim },
        # §6.12 A2: identity only from the proxy's verified assertion; empty disables it.
        { name = "FACTORY_ACCESS_TEAM_DOMAIN", value = var.access_team_domain },
        { name = "FACTORY_ACCESS_AUD", value = var.access_aud != "" ? var.access_aud : (local.cloudflare_enabled && var.access_team_domain != "" ? cloudflare_zero_trust_access_application.factory[0].aud : "") },
        # #865: first-admin setup. Only the digest and expiry of the installer's one-time token; both empty once an admin exists.
        { name = "FACTORY_BOOTSTRAP_TOKEN_SHA256", value = var.bootstrap_token_sha256 },
        { name = "FACTORY_BOOTSTRAP_TOKEN_EXPIRES_AT", value = var.bootstrap_token_expires_at },
        # CF6: repository agents this deployment allowlists (comma-separated ids); empty admits none.
        { name = "FACTORY_REPOSITORY_AGENT_IDS", value = var.repository_agent_ids },
        { name = "FACTORY_RUNTIME", value = "ecs" },
        { name = "FACTORY_ECS_CLUSTER", value = aws_ecs_cluster.factory.name },
        { name = "FACTORY_ECS_SUBNETS", value = join(",", local.agents_subnet_ids) },
        { name = "FACTORY_ECS_SECURITY_GROUPS", value = aws_security_group.agents.id },
        { name = "FACTORY_ECS_ASSIGN_PUBLIC_IP", value = "false" },
        # Private network: the control plane answers only the hosts this deployment names (plus internal names).
        { name = "FACTORY_ALLOWED_HOSTS", value = join(",", local.allowed_hosts) },
        { name = "FACTORY_DEFAULT_POLICY", value = jsonencode({ routes = [] }) },
        # §6.9 M3: the models gatekeeper-egress offers, so an admin sets an agent's models from what exists.
        { name = "FACTORY_MODEL_CATALOG", value = jsonencode({ for name, m in var.model_catalog : name => { for k, v in m : k => v if v != null } }) },
        { name = "FACTORY_DEFAULT_MODEL", value = var.default_model },
        { name = "AWS_REGION", value = var.aws_region },
        { name = "AWS_DEFAULT_REGION", value = var.aws_region },
        { name = "FACTORY_ECS_TASKS", value = local.agent_task_map },
        # Agent admission builds (§6.8 L3/L4) push <agentId>-<commit[:12]> images here.
        { name = "FACTORY_ECR_REPO_URI", value = aws_ecr_repository.dynamic_agents.repository_url },
        { name = "FACTORY_AGENT_BUILDER_PROJECT", value = aws_codebuild_project.factory_agent_builder.name },
        # CF6, SK4: an agent created from a configuration with adopted skills runs the shared runtime with them layered on.
        { name = "FACTORY_SKILLS_BUILDER_PROJECT", value = aws_codebuild_project.factory_skills_builder.name },
        { name = "FACTORY_AGENT_SOURCE_TOKEN_HOSTS", value = join(",", var.agent_source_token_hosts) },
        { name = "FACTORY_LEDGER_PATH", value = "/data/ledger.jsonl" },
        { name = "FACTORY_LEDGER_WORM_URI", value = "s3://${aws_s3_bucket.ledger_worm.bucket}/ledger" },
        { name = "FACTORY_LEDGER_RETENTION_DAYS", value = tostring(var.ledger_retention_days) },
        # §6.14 SK3: versioned deployment configuration (source, skills, policy) per agent.
        { name = "FACTORY_CONFIG_STORE_URI", value = "s3://${aws_s3_bucket.config.bucket}/config" },
        # §6.14 SK1, A21: content-addressed package store for uploaded skill packages.
        { name = "FACTORY_SKILL_PACKAGES_URI", value = "s3://${aws_s3_bucket.skill_packages.bucket}/packages" },
        # LG2 recovery: empty except for the one deploy that archives a failed ledger (exact failing seq + reason).
        # LG2: a failed ledger is archived on boot. These settings may name a reason; a stale seq never blocks recovery.
        { name = "FACTORY_LEDGER_RECOVER_SEQ", value = var.ledger_recover_seq },
        { name = "FACTORY_LEDGER_RECOVER_REASON", value = var.ledger_recover_reason },
        { name = "FACTORY_SECRETS_AWS_PREFIX", value = "factory/${var.environment}/" },
        # A2, K7: the permanent key that signs sign-in tokens, read by name from the secret store by the control plane only.
        { name = "FACTORY_AS_SIGNING_KEY_SECRET", value = "FACTORY_AS_SIGNING_KEY" },
        local.run_token_alg_env,
        # A2: how many of our own proxies add an address to X-Forwarded-For, so limits count the real client.
        { name = "FACTORY_TRUSTED_PROXY_COUNT", value = tostring(local.trusted_proxy_count) },
        # #606: online rotation of service:break-glass writes this existing secret, then revokes the old key.
        { name = "FACTORY_BREAK_GLASS_SECRET_ID", value = "factory/${var.environment}/BREAK_GLASS_KEY" },
        { name = "FACTORY_PUBLIC_URL", value = local.cp_url },
        # §6.11: where people's browsers reach the factory (OAuth consent callbacks and reconnect links).
        { name = "FACTORY_PUBLIC_BASE_URL", value = var.factory_public_base_url },
        { name = "FACTORY_LOGIN_BASE_URL", value = var.factory_login_base_url },
        # GAP-306: hosts a sign-in may start and finish on (factory., auth.), so the callback follows the host people browse.
        { name = "FACTORY_LOGIN_ALLOWED_ORIGINS", value = join(",", var.factory_login_allowed_origins) },
        # The host people browse. factory_session is host-only, so consent links and a sign-in started here must use this origin.
        { name = "FACTORY_CONSOLE_BASE_URL", value = var.ui_hostname != "" ? "https://${var.ui_hostname}" : "" },
        # Origins that never get CORS even when listed above (a legacy host). No built-in names.
        { name = "FACTORY_CORS_DENIED_ORIGINS", value = join(",", var.cors_denied_origins) },
        { name = "FACTORY_GATEKEEPER_EGRESS_URL", value = local.gatekeeper_egress_url },
        # Where factory-registered agents keep their minds and send logs (aws/ecs.ts registers their task definitions).
        { name = "FACTORY_MIND_BUCKET", value = aws_s3_bucket.mind.bucket },
        # RT9: the role access to one memory folder is made from (property-manager/src/memory-access.ts).
        { name = "FACTORY_MEMORY_ACCESS_ROLE_ARN", value = aws_iam_role.memory_access.arn },
        # agent-factory #561: every agent role the control plane creates or writes carries this boundary (iam.ts).
        { name = "FACTORY_AGENT_ROLE_BOUNDARY_ARN", value = aws_iam_policy.agent_role_boundary.arn },
        { name = "FACTORY_LOG_GROUP", value = aws_cloudwatch_log_group.factory.name },
        # Gatekeeper-held secrets (S1): the control plane is denied them, pre-flight never reads them, and they are
        # never put in an agent task definition (aws/ecs.ts).
        { name = "FACTORY_GATEKEEPER_EGRESS_HELD_SECRETS", value = join(",", local.held_secret_names) },
        # E4: reserved prefix of runtime-added system secrets (control plane writes only; the gatekeeper-egress reads).
        local.runtime_secret_prefix_env,
        # GAP-068 migration (TSK-066): imported once into the systems store; existing systems are never overwritten.
        { name = "FACTORY_SYSTEMS_IMPORT", value = local.systems_import },
        { name = "GATEKEEPER_INGRESS_URL", value = local.gatekeeper_ingress_url },
        { name = "FACTORY_EVENT_BUS", value = "eventbridge:${aws_cloudwatch_event_bus.factory.name}" },
        { name = "FACTORY_ACCOUNTANT_ROLE_ARN", value = aws_iam_role.accountant.arn },
        { name = "FACTORY_AWS_DATA_EXPORT_URI", value = "s3://${aws_s3_bucket.data_exports.bucket}/exports" },
        { name = "MEMORY_STORE_DIR", value = "/tmp/mind" },
        { name = "MEMORY_EPHEMERAL_DIR", value = "/tmp/ephemeral" },
        { name = "FACTORY_IDLE_MS", value = "3600000" },
        # RT9: only for the warning an admin gets before the account runs out of room. 0: no warning ahead.
        { name = "FACTORY_CLOUD_TASK_LIMIT", value = tostring(var.cloud_task_limit) },
        ], local.addon_control_plane_env, local.control_plane_outbound_proxy_env, var.shared_runtime_image == "" ? [] : [
        # RT1, CF6: the pinned shared runtime new agents run on. Unset, POST /api/v1/agents answers 503.
        { name = "FACTORY_RUNTIME_IMAGE", value = var.shared_runtime_image },
        { name = "FACTORY_RUNTIME_COMMIT", value = var.shared_runtime_commit },
        { name = "FACTORY_RUNTIME_REPO", value = var.shared_runtime_repo },
        # RT10: the image and size of an agent's container when an admin gives it a workspace.
        { name = "FACTORY_WORKSPACE_IMAGE", value = var.workspace_image },
        { name = "FACTORY_WORKSPACE_CPU", value = tostring(var.workspace_cpu) },
        { name = "FACTORY_WORKSPACE_MEMORY_MIB", value = tostring(var.workspace_memory_mib) },
      ])
      secrets = concat([
        { name = "FACTORY_TOKEN", valueFrom = local.secret["FACTORY_TOKEN"] },
        { name = "FACTORY_GATEKEEPER_EGRESS_TOKEN", valueFrom = local.service_key_arn["GATEKEEPER_EGRESS"] },
        { name = "GATEKEEPER_INGRESS_TOKEN", valueFrom = local.secret["GATEKEEPER_INGRESS_TOKEN"] },
        { name = "FACTORY_CALLBACK_SIGNING_KEY", valueFrom = local.secret["FACTORY_CALLBACK_SIGNING_KEY"] },
        ], !var.seed_service_keys ? [] : [
        # Fresh install only: the control plane registers the gatekeepers' installer-made keys (hash only) if absent.
        for k in sort(tolist(local.service_key_names)) : { name = "FACTORY_SEED_KEY_${k}", valueFrom = local.service_key_arn[k] }
        ], var.agent_source_token_secret_arn == "" ? [] : [
        # Registration reads skill.yaml from the named repository (TSK-055); the token is sent only to
        # var.agent_source_token_hosts (FACTORY_AGENT_SOURCE_TOKEN_HOSTS).
        { name = "FACTORY_AGENT_SOURCE_TOKEN", valueFrom = var.agent_source_token_secret_arn },
      ])
      mountPoints      = [{ sourceVolume = "data", containerPath = "/data" }]
      stopTimeout      = 30
      logConfiguration = local.log["control-plane"]
    },
    local.otel,
  ])
}

resource "aws_ecs_service" "control_plane" {
  count           = local.images_ready ? 1 : 0
  name            = "control-plane"
  cluster         = aws_ecs_cluster.factory.id
  task_definition = aws_ecs_task_definition.control_plane[0].arn
  desired_count   = 1
  launch_type     = "FARGATE"
  # LG1: stop the old task before starting the new one: two writers would tear and fork the ledger chain.
  # (6bf03d0 flipped this to 100/200 under the same comment; conformance now fails if it changes.)
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100
  # The old task is stopped first (LG1), so the new one waits for the ledger lease, loads configuration and only then listens
  # on the probe port (about 60 to 100 s before the fast start, GAP-288). Without a grace period the ALB's 3 failed probes (90 s) can stop it before it is up
  # (28 Nov 2026: b94d9b8 rolled twice and failed ELB health checks; the same image served traffic in between).
  health_check_grace_period_seconds = 600
  # R5 (GAP-484): a deploy that does not become healthy goes back to the last working task definition by itself.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = local.service_subnet_ids
    security_groups  = [aws_security_group.control_plane.id]
    assign_public_ip = false
  }
  dynamic "load_balancer" {
    for_each = local.alb_enabled ? [1] : []
    content {
      target_group_arn = aws_lb_target_group.control[0].arn
      container_name   = "control-plane"
      container_port   = 8088
    }
  }
  service_registries {
    registry_arn = aws_service_discovery_service.svc["control-plane"].arn
  }
  depends_on = [aws_lb_listener.https, aws_efs_mount_target.ledger, aws_route_table_association.island_service, aws_route_table_association.island_egress_task, aws_vpc_endpoint.s3_services, aws_route_table_association.service]
}

# ---- gatekeeper-egress: the only route out for agents --------------------------------------------------

resource "aws_ecs_task_definition" "gatekeeper_egress" {
  count                    = local.images_ready ? 1 : 0
  family                   = "${local.name}-gatekeeper-egress"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE", "EC2"]
  cpu                      = "512"
  memory                   = "1024"
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.gatekeeper_egress.arn
  container_definitions = jsonencode([
    {
      name         = "gatekeeper-egress"
      image        = var.gatekeeper_egress_image
      essential    = true
      portMappings = [{ containerPort = 8081 }]
      healthCheck  = local.health_check["8081"]
      # Model calls may stream for minutes: the longest stop time Fargate allows, for the drain on SIGTERM.
      stopTimeout = 120
      environment = concat(local.otel_env, [
        { name = "PORT", value = "8081" },
        # Bedrock calls and the first-login model listing (epic #1002 item 17) sign for this region.
        { name = "AWS_REGION", value = var.aws_region },
        { name = "FACTORY_URL", value = local.cp_url },
        { name = "FACTORY_CONTROL_PLANE_URL", value = local.cp_url },
        # It reads the public keys from the control plane (/jwks) and holds no key that could sign a run token.
        local.run_token_alg_env,
        { name = "FACTORY_SECRETS_AWS_PREFIX", value = "factory/${var.environment}/" },
        # How long a stopping task lets model calls finish: 10 s less than stopTimeout below, so the last ledger rows get out.
        { name = "FACTORY_SHUTDOWN_GRACE_MS", value = "110000" },
        # E1: private systems agents may reach, by name. Empty: none.
        { name = "FACTORY_GATEKEEPER_PRIVATE_HOSTS", value = join(",", var.gatekeeper_private_hosts) },
        # E11: an action no skill declares is refused, unless this is false; then it is recorded and still sent.
        { name = "FACTORY_ENFORCE_DECLARED_ACTIONS", value = tostring(var.enforce_declared_actions) },
        { name = "FACTORY_GATEKEEPER_EGRESS_ROUTES", value = local.gatekeeper_egress_allowlist },
        { name = "FACTORY_GATEKEEPER_EGRESS_HELD_SECRETS", value = join(",", local.held_secret_names) },
        # E4: reserved prefix of runtime-added system secrets (control plane writes only; the gatekeeper-egress reads).
        local.runtime_secret_prefix_env,
        # The only hosts the control plane itself may reach through this gatekeeper (port 443). Empty: none.
        { name = "FACTORY_GATEKEEPER_CONTROL_TUNNEL_HOSTS", value = join(",", var.control_plane_tunnel_hosts) },
        # K4 (GAP-067): hosts a sign-in link in an agent's message may point at. The console host holds the browser session.
        { name = "FACTORY_PUBLIC_BASE_URL", value = var.factory_public_base_url },
        { name = "FACTORY_CONSOLE_BASE_URL", value = var.ui_hostname != "" ? "https://${var.ui_hostname}" : "" },
        { name = "FACTORY_LOGIN_BASE_URL", value = var.factory_login_base_url },
        # The project a gcp-sa-jwt billing route may query. Empty: those routes answer 503.
        { name = "FACTORY_GCP_BILLING_PROJECT", value = var.gcp_billing_project },
        { name = "FACTORY_PRICES", value = var.gatekeeper_egress_prices },
        { name = "FACTORY_MODEL_CATALOG", value = jsonencode({ for name, m in var.model_catalog : name => { for k, v in m : k => v if v != null } }) },
        { name = "FACTORY_DEFAULT_MODEL", value = var.default_model },
        # GAP-419: tag the person's text as guardContent for a selective account guardrail.
        { name = "FACTORY_BEDROCK_GUARD_USER_INPUT", value = var.bedrock_guard_user_input ? "true" : "false" },
        { name = "FACTORY_TRACE_PROMPTS", value = var.trace_prompts ? "on" : "off" },
        { name = "FACTORY_TRACE_DIR", value = "/tmp/traces" },
        { name = "MAX_A2A_HOPS", value = tostring(var.buzz_max_a2a_hops) },
      ], local.addon_gatekeeper_env)
      secrets = [
        { name = "FACTORY_GATEKEEPER_EGRESS_TOKEN", valueFrom = local.service_key_arn["GATEKEEPER_EGRESS"] },
      ]
      logConfiguration = local.log["gatekeeper-egress"]
    },
    local.otel,
  ])
}

resource "aws_ecs_service" "gatekeeper_egress" {
  count           = local.images_ready ? 1 : 0
  name            = "gatekeeper-egress"
  cluster         = aws_ecs_cluster.factory.id
  task_definition = aws_ecs_task_definition.gatekeeper_egress[0].arn
  # dual_homed: one task on the gatekeeper-egress host (egress.tf), in that host's AZ; nat/none: Fargate in the
  # private service subnets, or the egress subnets under island option B (operator VPC, see network.tf). Either way the task has no public IP.
  desired_count = var.egress_mode == "dual_homed" ? 1 : var.gatekeeper_egress_count
  launch_type   = var.egress_mode == "dual_homed" ? "EC2" : null
  # The first task is on demand, so a Spot reclaim never takes the only one; tasks above it use Spot.
  dynamic "capacity_provider_strategy" {
    for_each = var.egress_mode == "dual_homed" ? [] : [1]
    content {
      capacity_provider = "FARGATE"
      base              = 1
      weight            = 0
    }
  }
  dynamic "capacity_provider_strategy" {
    for_each = var.egress_mode == "dual_homed" ? [] : [1]
    content {
      capacity_provider = "FARGATE_SPOT"
      weight            = 1
    }
  }
  # Lets a changed strategy update the service in place; without it the provider replaces the service.
  force_new_deployment = var.egress_mode == "dual_homed" ? null : true
  dynamic "placement_constraints" {
    for_each = var.egress_mode == "dual_homed" ? [1] : []
    content {
      type       = "memberOf"
      expression = "attribute:factory.role == gatekeeper-egress"
    }
  }
  deployment_minimum_healthy_percent = var.egress_mode == "dual_homed" ? 0 : 100
  deployment_maximum_percent         = var.egress_mode == "dual_homed" ? 100 : 200
  # R5 (GAP-484): a deploy that does not become healthy goes back to the last working task definition by itself.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = var.egress_mode == "dual_homed" ? [local.gatekeeper_egress_subnet_ids[0]] : local.gatekeeper_egress_subnet_ids
    security_groups  = [aws_security_group.gatekeeper_egress.id]
    assign_public_ip = false
  }
  service_registries {
    registry_arn = aws_service_discovery_service.svc["gatekeeper-egress"].arn
  }
  # Safe cutover: new tasks (no public IP) start only after the service subnets route through the egress point.
  depends_on = [aws_ecs_cluster_capacity_providers.factory, aws_route_table_association.island_service, aws_route_table_association.island_egress_task, aws_vpc_endpoint.s3_services, aws_route_table_association.service]
}

# ---- gatekeeper-ingress ---------------------------------------------------------------------------------

resource "aws_iam_role" "gatekeeper_ingress" {
  name               = "${local.name}-gatekeeper-ingress"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy" "gatekeeper_ingress" {
  name = "discord-token-only"
  role = aws_iam_role.gatekeeper_ingress.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = "${local.secret_arn}/*DISCORD_BOT_TOKEN*" }]
  })
}

resource "aws_ecs_task_definition" "gatekeeper_ingress" {
  count                    = local.images_ready ? 1 : 0
  family                   = "${local.name}-gatekeeper-ingress"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = var.enable_cloudflare_tunnel ? "512" : "256"
  memory                   = var.enable_cloudflare_tunnel ? "1024" : "512"
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.gatekeeper_ingress.arn
  container_definitions = jsonencode(concat([{
    name         = "gatekeeper-ingress"
    image        = var.gatekeeper_ingress_image
    essential    = true
    portMappings = [{ containerPort = 8090 }]
    healthCheck  = local.health_check["8090"]
    environment = [
      { name = "PORT", value = "8090" },
      { name = "FACTORY_URL", value = local.cp_url },
      { name = "FACTORY_CONTROL_PLANE_URL", value = local.cp_url },
      { name = "FACTORY_SECRETS_AWS_PREFIX", value = "factory/${var.environment}/" },
      { name = "BUZZ_RELAY_URL", value = var.buzz_relay_url },
      { name = "BUZZ_GROUPS", value = var.buzz_groups },
      { name = "MAX_A2A_HOPS", value = tostring(var.buzz_max_a2a_hops) },
    ]
    secrets = concat([
      { name = "FACTORY_TOKEN", valueFrom = local.service_key_arn["GATEKEEPER_INGRESS"] },
      { name = "GATEKEEPER_INGRESS_TOKEN", valueFrom = local.secret["GATEKEEPER_INGRESS_TOKEN"] },
      ], var.buzz_invite_code_secret_arn == "" ? [] : [
      { name = "BUZZ_INVITE_CODE", valueFrom = var.buzz_invite_code_secret_arn },
    ])
    logConfiguration = local.log["gatekeeper-ingress"]
    }], var.enable_cloudflare_tunnel ? [{
    # Sidecar: cloudflared reads TUNNEL_TOKEN from the Secrets Manager secret the installer wrote
    # (adopter-supplied tunnel token). This module never receives the token in plaintext.
    name      = "cloudflared"
    image     = var.cloudflared_image
    essential = true
    command   = ["tunnel", "--no-autoupdate", "run"]
    secrets = [
      { name = "TUNNEL_TOKEN", valueFrom = var.cloudflare_tunnel_token_secret_arn },
    ]
    logConfiguration = local.log["gatekeeper-ingress"]
  }] : []))
}

resource "aws_ecs_service" "gatekeeper_ingress" {
  count           = local.images_ready ? 1 : 0
  name            = "gatekeeper-ingress"
  cluster         = aws_ecs_cluster.factory.id
  task_definition = aws_ecs_task_definition.gatekeeper_ingress[0].arn
  # Pinned to 1, not a variable. Each task opens its own chat-platform sessions and keeps per-process dedupe and turn
  # state, and control-plane callbacks reach a single task through DNS, so a second task would duplicate sessions and
  # split that state. Raising it needs a shared owner for those sessions first.
  desired_count = 1
  # On-demand, not Spot: this one task holds every agent's Discord presence, so a Spot reclaim would drop all of them
  # at once (a reclaim killed it during a deploy on 2026-09-30).
  launch_type = "FARGATE"
  # R5 (GAP-484): a deploy that does not become healthy goes back to the last working task definition by itself.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = local.service_subnet_ids
    security_groups  = [aws_security_group.gatekeeper_ingress.id]
    assign_public_ip = false
  }
  service_registries {
    registry_arn = aws_service_discovery_service.svc["gatekeeper-ingress"].arn
  }
  # Safe cutover: new tasks (no public IP) start only after the service subnets route through the egress point.
  depends_on = [aws_route_table_association.island_service, aws_route_table_association.island_egress_task, aws_vpc_endpoint.s3_services, aws_route_table_association.service]
}

# ---- garrison: 3D command & control gaming interface ------------------------

resource "aws_ecs_task_definition" "garrison" {
  count                    = local.images_ready && local.garrison_on ? 1 : 0
  family                   = "${local.name}-garrison"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = "1024"
  memory                   = "2048"
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.garrison[0].arn
  container_definitions = jsonencode([{
    name         = "garrison"
    image        = var.garrison_image
    essential    = true
    portMappings = [{ containerPort = 3000 }]
    environment = [
      { name = "PORT", value = "3000" },
      { name = "HOST", value = "0.0.0.0" },
      { name = "NODE_ENV", value = "production" },
      { name = "FACTORY_URL", value = local.cp_url },
      { name = "FACTORY_CONTROL_PLANE_URL", value = local.cp_url },
      { name = "AWS_REGION", value = var.aws_region },
    ]
    # §6.12 A2: no secrets. Garrison forwards each caller's own verified credential; it holds no factory token.
    logConfiguration = local.log["control-plane"]
  }])
}

resource "aws_ecs_service" "garrison" {
  count           = local.images_ready && local.garrison_on ? 1 : 0
  name            = "garrison"
  cluster         = aws_ecs_cluster.factory.id
  task_definition = aws_ecs_task_definition.garrison[0].arn
  # Pinned to 1, not a variable. Its state model is not verified for more than one task, and this service runs only on
  # FARGATE_SPOT with no on-demand base, so extra tasks would be Spot capacity with no fallback.
  desired_count = 1
  capacity_provider_strategy {
    capacity_provider = "FARGATE_SPOT"
    weight            = 1
  }
  # R5 (GAP-484): a deploy that does not become healthy goes back to the last working task definition by itself.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = local.service_subnet_ids
    security_groups  = [aws_security_group.garrison[0].id]
    assign_public_ip = false
  }
  dynamic "load_balancer" {
    for_each = local.garrison_enabled && local.alb_enabled ? [1] : []
    content {
      target_group_arn = aws_lb_target_group.garrison[0].arn
      container_name   = "garrison"
      container_port   = 3000
    }
  }
  service_registries {
    registry_arn = aws_service_discovery_service.svc["garrison"].arn
  }
  depends_on = [aws_ecs_cluster_capacity_providers.factory, aws_lb_listener.https, aws_route_table_association.island_service, aws_route_table_association.island_egress_task, aws_vpc_endpoint.s3_services, aws_route_table_association.service]
}

# ---- agents: task definitions only; the control plane RunTasks them from zero -----------------

resource "aws_ecs_task_definition" "agent" {
  for_each                 = local.agent_images
  family                   = "${local.name}-agent-${each.key}"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(var.agents[each.key].cpu)
  memory                   = tostring(var.agents[each.key].memory)
  execution_role_arn       = aws_iam_role.agent_execution.arn
  task_role_arn            = aws_iam_role.agent[each.key].arn
  container_definitions = jsonencode([{
    name      = "worker"
    image     = each.value
    essential = true
    environment = [
      { name = "AGENT_ID", value = each.key },
      { name = "MEMORY_DIR", value = "/tmp/mind" },
      { name = "MEMORY_PREFIX", value = each.key },
      { name = "MEMORY_STORE_URI", value = "s3://${aws_s3_bucket.mind.bucket}" },
      { name = "FACTORY_GATEKEEPER_EGRESS_URL", value = local.gatekeeper_egress_url },
      { name = "FACTORY_URL", value = local.cp_url },
      { name = "FACTORY_CONTROL_PLANE_URL", value = local.cp_url },
    ]
    # S1: a secret the gatekeeper-egress holds (provider_secret_names), or one under the reserved runtime prefix, never reaches an agent container (local.agent_container_secrets).
    secrets          = local.agent_container_secrets[each.key]
    logConfiguration = local.log["agent"]
  }])
}

# ---- console: 2D dashboard -----------------------------------------------
resource "aws_ecs_task_definition" "console" {
  count                    = local.images_ready && var.console_image != "" ? 1 : 0
  family                   = "${local.name}-console"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.console.arn
  container_definitions = jsonencode([
    {
      name      = "console"
      image     = var.console_image
      essential = true
      # 3001: private probe listener (front-door Phase 0, R17). The ALB health-checks it; no listener rule routes to it.
      portMappings = [{ containerPort = 3000, protocol = "tcp" }, { containerPort = 3001, protocol = "tcp" }]
      healthCheck  = local.health_check["3001"]
      environment = concat([
        { name = "NODE_ENV", value = "production" },
        { name = "FACTORY_CONTROL_PLANE_URL", value = "http://control-plane.factory.internal:8088" },
        { name = "PORT", value = "3000" },
        { name = "FACTORY_CONSOLE_INTERNAL_HEALTH_PORT", value = "3001" },
        { name = "FACTORY_ENVIRONMENT_LABEL", value = var.environment_label != "" ? var.environment_label : upper("aws ${var.environment}") },
        { name = "FACTORY_CONSOLE_OVERWORLD", value = var.enable_overworld ? "on" : "off" },
        # The neck the console's Overworld head calls: this deployment's own api host. The console has no built-in default.
        { name = "FACTORY_API_ORIGIN", value = "https://${var.api_hostname}" },
      ], local.garrison_on ? [{ name = "GARRISON_UPSTREAM", value = "http://garrison.factory.internal:3000" }] : [], local.addon_console_env)
      # §6.12 A2: no secrets. The console forwards each caller's own Access assertion; it holds no factory token.
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.factory.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "console"
        }
      }
    }
  ])
}

resource "aws_ecs_service" "console" {
  count           = local.images_ready && var.console_image != "" ? 1 : 0
  name            = "console"
  cluster         = aws_ecs_cluster.factory.id
  task_definition = aws_ecs_task_definition.console[0].arn
  desired_count   = var.console_count
  launch_type     = "FARGATE"

  # R5 (GAP-484): a deploy that does not become healthy goes back to the last working task definition by itself.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = local.service_subnet_ids
    security_groups  = [aws_security_group.console.id]
    assign_public_ip = false
  }
  dynamic "load_balancer" {
    for_each = local.alb_enabled ? [1] : []
    content {
      target_group_arn = aws_lb_target_group.console[0].arn
      container_name   = "console"
      container_port   = 3000
    }
  }
  # Cloud Map name stays valid when the console task restarts, so the Cloudflare tunnel can target it.
  service_registries {
    registry_arn = aws_service_discovery_service.svc["console"].arn
  }
  # Safe cutover: new tasks (no public IP) start only after the service subnets route through the egress point.
  depends_on = [aws_route_table_association.island_service, aws_route_table_association.island_egress_task, aws_vpc_endpoint.s3_services, aws_route_table_association.service]
}

# S20: opt-in outbound HTTPS proxy for the control plane's own third-party calls. Island placement only, and only when set;
# otherwise no variable is added and the control plane connects directly as before.
locals {
  control_plane_outbound_proxy_env = var.existing_vpc_service_placement != "island" && !(var.existing_vpc_id == null && var.vpc_endpoints_mode != "all") ? [] : (
    var.control_plane_outbound_via_gatekeeper ? [
      # The gatekeeper-egress tunnels only the hosts in control_plane_tunnel_hosts, and only for the service key sent here.
      { name = "FACTORY_OUTBOUND_HTTPS_PROXY", value = local.gatekeeper_egress_url },
      { name = "FACTORY_OUTBOUND_HTTPS_PROXY_AUTH", value = "service-key" },
      ] : var.control_plane_outbound_https_proxy != "" ? [
      { name = "FACTORY_OUTBOUND_HTTPS_PROXY", value = var.control_plane_outbound_https_proxy },
    ] : []
  )
}
