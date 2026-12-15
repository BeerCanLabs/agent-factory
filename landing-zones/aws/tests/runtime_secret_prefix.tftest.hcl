# E4-S2 (#1154): the reserved runtime-secret prefix. Plan-only tests with mocked providers: no credentials, no network.
# The rendered policies and container definitions depend on resource ARNs that are unknown until apply, so the tests
# read the locals that iam.tf and ecs.tf use verbatim (local.runtime_secret_statements, local.runtime_secret_prefix_env).
# Values are example values only. Run: init with -backend=false, then the test command (scripts/conformance.sh and CI do this).
mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = {
      names = ["us-example-1a", "us-example-1b", "us-example-1c"]
    }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
}

mock_provider "random" {}
mock_provider "cloudflare" {}

variables {
  account_id      = "123456789012"
  ingress_mode    = "cidrs"
  ingress_cidrs   = ["192.0.2.0/24"]
  certificate_arn = "arn:aws:acm:us-example-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
  auth_hostname   = "auth.example.com"
  api_hostname    = "api.example.com"
  aws_region      = "us-example-1"
  environment     = "stage"
}

override_resource {
  target          = aws_subnet.service[0]
  override_during = plan
  values          = { id = "subnet-svc-0" }
}

# AC1: the control plane may write the reserved prefix (write-only actions) and is denied reading it.
run "control_plane_write_only" {
  command = plan

  assert {
    condition     = local.runtime_secret_arns == "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/runtime/*"
    error_message = "the reserved prefix ARN pattern is factory/<env>/runtime/*"
  }
  assert {
    condition     = local.runtime_secret_statements.control_plane_write.Effect == "Allow" && local.runtime_secret_statements.control_plane_write.Resource == local.runtime_secret_arns && toset(local.runtime_secret_statements.control_plane_write.Action) == toset(["secretsmanager:PutSecretValue", "secretsmanager:CreateSecret", "secretsmanager:DescribeSecret"])
    error_message = "the control plane must have a write-only Allow (Put, Create, Describe; no Get) on the reserved prefix"
  }
  assert {
    condition     = local.runtime_secret_statements.control_plane_deny.Effect == "Deny" && local.runtime_secret_statements.control_plane_deny.Resource == local.runtime_secret_arns && toset(local.runtime_secret_statements.control_plane_deny.Action) == toset(["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"])
    error_message = "the control plane must explicitly Deny reading the reserved prefix"
  }
}

# AC2: execution role, agent role boundary and the Keymaster's wildcard allow.
run "other_roles_denied_or_excluded" {
  command = plan

  assert {
    condition     = local.runtime_secret_statements.execution_deny.Effect == "Deny" && local.runtime_secret_statements.execution_deny.Resource == local.runtime_secret_arns && toset(local.runtime_secret_statements.execution_deny.Action) == toset(["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue", "secretsmanager:CreateSecret", "secretsmanager:PutSecretValue"])
    error_message = "the execution role must explicitly Deny reading and creating under the reserved prefix"
  }
  assert {
    condition     = local.runtime_secret_statements.boundary_deny.Effect == "Deny" && local.runtime_secret_statements.boundary_deny.Resource == local.runtime_secret_arns && toset(local.runtime_secret_statements.boundary_deny.Action) == toset(["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue", "secretsmanager:CreateSecret", "secretsmanager:PutSecretValue"])
    error_message = "the agent role boundary must explicitly Deny reading and creating under the reserved prefix"
  }
  assert {
    condition     = local.runtime_secret_statements.keymaster_agent_secrets.Sid == "KeymasterAgentSecrets" && local.runtime_secret_statements.keymaster_agent_secrets.Effect == "Allow" && !contains(keys(local.runtime_secret_statements.keymaster_agent_secrets), "NotResource") && local.runtime_secret_statements.keymaster_agent_secrets.Resource == "${local.secret_arn}/*" && local.secret_arn == "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}"
    error_message = "the Keymaster's allow must stay scoped to factory/<env>/* (a positive Resource, never NotResource), so it cannot widen"
  }
  assert {
    condition     = toset(local.runtime_secret_statements.keymaster_agent_secrets.Action) == toset(local.runtime_secret_statements.control_plane_write.Action) && length(setintersection(toset(local.runtime_secret_statements.keymaster_agent_secrets.Action), toset(local.runtime_secret_statements.control_plane_deny.Action))) == 0
    error_message = "the Keymaster and control-plane grants on the prefix are the same write-only action set, and none of those actions is denied (the Deny covers reads only), so the control plane keeps its write path"
  }
  assert {
    condition     = !contains(local.runtime_secret_statements.keymaster_agent_secrets.Action, "secretsmanager:GetSecretValue")
    error_message = "the Keymaster's wildcard allow stays write-only"
  }
}

# AC3: the held list is unchanged and the provider-key Deny still covers exactly the held names.
run "held_list_unchanged" {
  command = plan

  assert {
    condition     = jsonencode(local.held_secret_names) == jsonencode(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "NOTION_API_KEY", "MOTION_API_KEY"])
    error_message = "held_secret_names must be unchanged (E4-S2 does not touch it)"
  }
  assert {
    condition     = jsonencode(local.provider_secret_arns) == jsonencode([for n in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "NOTION_API_KEY", "MOTION_API_KEY"] : "${local.secret_arn}/${n}-??????"])
    error_message = "the NeverReadProviderKeys resources (provider_secret_arns) must be unchanged"
  }
  assert {
    condition     = !anytrue([for a in local.provider_secret_arns : strcontains(a, "/runtime/")])
    error_message = "the reserved prefix is not part of the held name list"
  }
}

# AC4: the only task-definition difference is the one new environment entry; both tasks use this same value.
run "env_entry" {
  command = plan

  assert {
    condition     = local.runtime_secret_prefix_env == { name = "FACTORY_RUNTIME_SECRET_PREFIX", value = "factory/${var.environment}/runtime/" }
    error_message = "the new entry carries factory/<env>/runtime/"
  }
}

run "custom_prefix" {
  command = plan
  variables {
    runtime_secret_prefix = "added-systems"
  }
  assert {
    condition     = local.runtime_secret_prefix_env.value == "factory/${var.environment}/added-systems/" && endswith(local.runtime_secret_arns, ":factory/${var.environment}/added-systems/*")
    error_message = "the prefix follows runtime_secret_prefix"
  }
}

run "prefix_rejects_slash" {
  command = plan
  variables {
    runtime_secret_prefix = "a/b"
  }
  expect_failures = [var.runtime_secret_prefix]
}

# F2: the locals above are what the policies and task definitions really use (the rendered JSON is unknown at plan).
run "locals_are_wired_in" {
  command = plan

  assert {
    condition     = length(regexall("local\\.runtime_secret_statements\\.(keymaster_agent_secrets|control_plane_write|control_plane_deny|execution_deny|boundary_deny)", file("${path.module}/iam.tf"))) == 5
    error_message = "iam.tf must use each of the five runtime-secret statements once"
  }
  assert {
    condition     = length(regexall("local\\.runtime_secret_prefix_env,", file("${path.module}/ecs.tf"))) == 2
    error_message = "ecs.tf must add the prefix entry to exactly the control-plane and gatekeeper-egress environments"
  }
  assert {
    condition     = !strcontains(file("${path.module}/iam.tf"), "NotResource")
    error_message = "no policy in iam.tf uses NotResource"
  }
}

# E4-S3 AC3: an agent that declares a secret under the reserved prefix gets it injected nowhere; held names stay skipped.
run "agent_prefixed_secret_not_injected" {
  command = plan
  variables {
    agents = {
      castle = { image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/castle:1", secrets = ["factory/stage/runtime/SLACK_TOKEN", "runtime/OTHER_TOKEN", "NOTION_API_KEY", "ARCHIE_DISCORD_BOT_TOKEN"] }
    }
  }
  assert {
    condition     = [for s in local.agent_container_secrets.castle : s.name] == ["ARCHIE_DISCORD_BOT_TOKEN"]
    error_message = "a secret under the reserved prefix (full or relative) and a held name are never injected into the agent container"
  }
}

run "agent_prefix_follows_variable" {
  command = plan
  variables {
    runtime_secret_prefix = "added-systems"
    agents = {
      castle = { image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/castle:1", secrets = ["factory/stage/added-systems/X", "added-systems/Y", "factory/stage/runtime/Z"] }
    }
  }
  assert {
    condition     = [for s in local.agent_container_secrets.castle : s.name] == ["factory/stage/runtime/Z"]
    error_message = "the filter follows runtime_secret_prefix"
  }
}

run "agent_secrets_wired_in" {
  command = plan
  assert {
    condition     = strcontains(file("${path.module}/ecs.tf"), "local.agent_container_secrets[each.key]")
    error_message = "ecs.tf must use local.agent_container_secrets for the agent container secrets"
  }
}

# AC4: with no prefix only the held name list applies. The runtime_secret_prefix_set guard in secrets.tf is defensive: the
# variable's validation rejects a blank prefix, so no plan can reach its false branch. The unset or blank behavior is covered
# by the TypeScript runtimeSecretPrefix tests (gatekeeper-held.test.ts). These runs check that blank is rejected and that the
# default prefix drops only prefixed and held names.
run "blank_prefix_rejected" {
  command = plan
  variables {
    runtime_secret_prefix = ""
  }
  expect_failures = [var.runtime_secret_prefix]
}

run "prefix_filter_only_drops_prefixed_and_held" {
  command = plan
  variables {
    agents = {
      castle = { image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/castle:1", secrets = ["/X", "ARCHIE_TOKEN", "runtime", "NOTION_API_KEY"] }
    }
  }
  assert {
    condition     = local.runtime_secret_prefix_set && [for s in local.agent_container_secrets.castle : s.name] == ["/X", "ARCHIE_TOKEN", "runtime"]
    error_message = "only held names and names under the reserved prefix are dropped; an empty-prefix match must not drop everything that starts with a slash"
  }
}
