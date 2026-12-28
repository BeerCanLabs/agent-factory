# E4-S7: systems_import defaults to "[]"; feature flags keep their egress routes; held list and provider-key deny unchanged.
# Mocked providers, example values only. The task definition JSON depends on generated ids and ARNs, so the environment
# assertions use command = plan with override_resource blocks pinning those values (no account, no network).
mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = {
      names = ["us-example-1a", "us-example-1b", "us-example-1c"]
    }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  # Mocked resources return well-formed example ARNs so ARN-typed arguments validate during plan.
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-example-1:123456789012:loadbalancer/app/example/0000000000000000" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-example-1:123456789012:listener/app/example/0000000000000000/0000000000000000" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-example-1:123456789012:targetgroup/example/0000000000000000" }
  }
  mock_resource "aws_service_discovery_service" {
    defaults = { arn = "arn:aws:servicediscovery:us-example-1:123456789012:service/srv-example" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/example" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:us-example-1:123456789012:log-group:example" }
  }
  mock_resource "aws_wafv2_web_acl" {
    defaults = { arn = "arn:aws:wafv2:us-example-1:123456789012:regional/webacl/example/00000000-0000-0000-0000-000000000000" }
  }
}

mock_provider "random" {}
mock_provider "cloudflare" {}

variables {
  account_id               = "123456789012"
  ingress_mode             = "cidrs"
  ingress_cidrs            = ["192.0.2.0/24"]
  certificate_arn          = "arn:aws:acm:us-example-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
  auth_hostname            = "auth.example.com"
  api_hostname             = "api.example.com"
  control_plane_image      = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
  gatekeeper_ingress_image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
  gatekeeper_egress_image  = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
  console_image            = "123456789012.dkr.ecr.us-example-1.amazonaws.com/console:example"
}

# Values the plan leaves unknown (generated ids and ARNs) that feed the control-plane task definition. Pinned during plan so
# the task definition JSON is evaluable without an apply, and nothing is created (the module's prevent_destroy resources never exist).
# §6.20 (TSK-516): the add-on host settings the control plane is given.
override_resource {
  target          = aws_security_group.addons
  override_during = plan
  values          = { id = "sg-addons" }
}

override_resource {
  target          = aws_efs_file_system.addons
  override_during = plan
  values          = { id = "fs-addons", arn = "arn:aws:elasticfilesystem:us-example-1:123456789012:file-system/fs-addons" }
}

override_resource {
  target          = aws_iam_role.addon_task
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/addon-task" }
}

override_resource {
  target          = aws_iam_role.execution
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/execution" }
}

override_resource {
  target          = aws_service_discovery_private_dns_namespace.factory
  override_during = plan
  values          = { id = "ns-example", hosted_zone = "Z0000000000000" }
}

override_resource {
  target          = aws_security_group.agents
  override_during = plan
  values          = { id = "sg-example" }
}

override_resource {
  target          = aws_ecr_repository.dynamic_agents
  override_during = plan
  values          = { repository_url = "123456789012.dkr.ecr.us-example-1.amazonaws.com/example" }
}

override_resource {
  target          = aws_iam_policy.agent_role_boundary
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:policy/example" }
}

override_resource {
  target          = aws_iam_role.addon_execution
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/example" }
}

override_resource {
  target          = aws_iam_role.accountant
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/example" }
}

override_resource {
  target          = aws_iam_role.memory_access
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/example" }
}

override_data {
  target          = data.aws_secretsmanager_secret.platform_key
  values          = { arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:example" }
}

override_resource {
  target          = random_id.suffix
  override_during = plan
  values          = { hex = "0123abcd" }
}

override_resource {
  target          = aws_subnet.agents
  override_during = plan
  values          = { id = "subnet-example" }
}

run "default_is_empty" {
  command = plan

  assert {
    condition     = var.systems_import == "[]"
    error_message = "systems_import defaults to the JSON string []"
  }
  assert {
    condition     = [for e in jsondecode(aws_ecs_task_definition.control_plane[0].container_definitions)[0].environment : e.value if e.name == "FACTORY_SYSTEMS_IMPORT"][0] == "[]"
    error_message = "FACTORY_SYSTEMS_IMPORT is [] with the default variables"
  }
  assert {
    condition     = local.gatekeeper_egress_allowlist == var.gatekeeper_egress_routes
    error_message = "with every feature off the allowlist is the model routes unchanged"
  }
}

# §6.20 AS6 (GAP-540): the gatekeeper-egress is told where add-ons are; the agents are not.
run "gatekeeper_egress_knows_the_addon_address" {
  command = plan

  assert {
    condition     = [for e in jsondecode(aws_ecs_task_definition.gatekeeper_egress[0].container_definitions)[0].environment : e.value if e.name == "FACTORY_GATEKEEPER_ADDON_UPSTREAM"] == ["http://factory-addon-{name}.${local.ns}:{port}"]
    error_message = "the gatekeeper-egress task has the add-on address, as the console has"
  }
}

# E11 (GAP-070): an undeclared action is refused unless the operator turns that off.
run "undeclared_actions_are_refused_by_default" {
  command = plan

  assert {
    condition     = [for e in jsondecode(aws_ecs_task_definition.gatekeeper_egress[0].container_definitions)[0].environment : e.value if e.name == "FACTORY_ENFORCE_DECLARED_ACTIONS"] == ["true"]
    error_message = "the gatekeeper-egress refuses undeclared actions by default"
  }
}

run "refusing_undeclared_actions_can_be_turned_off" {
  command = plan

  variables {
    enforce_declared_actions = false
  }

  assert {
    condition     = [for e in jsondecode(aws_ecs_task_definition.gatekeeper_egress[0].container_definitions)[0].environment : e.value if e.name == "FACTORY_ENFORCE_DECLARED_ACTIONS"] == ["false"]
    error_message = "enforce_declared_actions = false reaches the gatekeeper-egress"
  }
}

run "tfvars_systems_import_still_imported" {
  command = plan

  variables {
    systems_import = "[{\"id\":\"example\",\"kind\":\"http\",\"upstream\":\"https://api.example.com\"}]"
  }

  assert {
    condition     = [for e in jsondecode(aws_ecs_task_definition.control_plane[0].container_definitions)[0].environment : e.value if e.name == "FACTORY_SYSTEMS_IMPORT"][0] == var.systems_import
    error_message = "a tfvars systems_import reaches FACTORY_SYSTEMS_IMPORT as before"
  }
}

run "feature_flags_keep_routes_with_empty_default" {
  command = plan

  variables {
    enable_discord_egress   = true
    enable_github_egress    = true
    signin_egress_providers = ["google"]
  }

  assert {
    condition     = toset([for r in jsondecode(local.gatekeeper_egress_allowlist) : r.id]) == toset(["anthropic", "openai", "models", "discord", "github", "google", "google-oauth"])
    error_message = "the egress routes of enabled flags are present although systems_import is empty"
  }
  assert {
    condition     = [for r in jsondecode(local.gatekeeper_egress_allowlist) : r if r.id == "discord"][0].upstream == "https://discord.com/api/v10"
    error_message = "the discord route is the same as before"
  }
}

run "tfvars_route_replaces_builtin_by_id" {
  command = plan

  variables {
    enable_github_egress = true
    systems_import       = "[{\"id\":\"github\",\"kind\":\"http\",\"upstream\":\"https://github.example.com\"}]"
  }

  assert {
    condition     = length([for r in jsondecode(local.gatekeeper_egress_allowlist) : r if r.id == "github"]) == 1 && [for r in jsondecode(local.gatekeeper_egress_allowlist) : r if r.id == "github"][0].upstream == "https://github.example.com"
    error_message = "a systems_import route with the same id wins, once"
  }
}

run "held_secrets_unchanged" {
  command = plan

  assert {
    condition     = jsonencode(local.held_secret_names) == jsonencode(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "NOTION_API_KEY", "MOTION_API_KEY"])
    error_message = "held_secret_names unchanged"
  }
  assert {
    condition     = [for e in jsondecode(aws_ecs_task_definition.control_plane[0].container_definitions)[0].environment : e.value if e.name == "FACTORY_GATEKEEPER_EGRESS_HELD_SECRETS"][0] == "ANTHROPIC_API_KEY,OPENAI_API_KEY,NOTION_API_KEY,MOTION_API_KEY"
    error_message = "the held-secrets environment value is unchanged"
  }
  assert {
    condition     = jsonencode(local.provider_secret_arns) == jsonencode([for n in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "NOTION_API_KEY", "MOTION_API_KEY"] : "${local.secret_arn}/${n}-??????"])
    error_message = "the NeverReadProviderKeys resources are unchanged"
  }
}

# The task-definition diff is only the FACTORY_SYSTEMS_IMPORT value: ecs.tf is untouched and no other environment entry
# follows systems_import.
run "only_systems_import_entry_varies" {
  command = plan

  variables {
    systems_import = "[{\"id\":\"example\",\"kind\":\"http\",\"upstream\":\"https://catalog.example.net\"}]"
  }

  assert {
    condition     = length([for e in jsondecode(aws_ecs_task_definition.control_plane[0].container_definitions)[0].environment : e if e.name != "FACTORY_SYSTEMS_IMPORT" && strcontains(e.value, "catalog.example.net")]) == 0
    error_message = "no other environment entry follows systems_import"
  }
}
