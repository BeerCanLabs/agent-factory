# E2-S2: cloudflare_admin_emails, the deprecated admin_emails alias, and no FACTORY_ADMIN_EMAILS in the control plane.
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
  account_id      = "123456789012"
  ingress_mode    = "cidrs"
  ingress_cidrs   = ["192.0.2.0/24"]
  certificate_arn = "arn:aws:acm:us-example-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
  auth_hostname   = "auth.example.com"
  api_hostname    = "api.example.com"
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

# Criterion 1: the old name still feeds the Access policy and warns.
run "alias_still_works_and_warns" {
  command = plan

  variables {
    cloudflare_zone_id    = "0123456789abcdef0123456789abcdef"
    cloudflare_account_id = "fedcba9876543210fedcba9876543210"
    cloudflare_hostname   = "factory.example.com"
    ingress_mode          = "cloudflare"
    admin_emails          = "a@example.com"
  }

  expect_failures = [check.admin_emails_deprecated]

  assert {
    condition     = contains(local.cloudflare_admin_email_list, "a@example.com") && contains(local.cloudflare_allowed_emails, "a@example.com")
    error_message = "the deprecated admin_emails value still reaches the Cloudflare Access allowed emails"
  }
  assert {
    condition     = contains([for i in local.cloudflare_root_allow_include : try(i.email.email, "")], "a@example.com")
    error_message = "the Access policy include list still contains a@example.com"
  }
}

# Criterion 2: the new name works with no warning (an unlisted check failure would fail this run).
run "new_name_works_without_warning" {
  command = plan

  variables {
    cloudflare_zone_id      = "0123456789abcdef0123456789abcdef"
    cloudflare_account_id   = "fedcba9876543210fedcba9876543210"
    cloudflare_hostname     = "factory.example.com"
    ingress_mode            = "cloudflare"
    cloudflare_admin_emails = "b@example.com, C@example.com"
  }

  assert {
    condition     = join(",", local.cloudflare_admin_email_list) == "b@example.com,c@example.com"
    error_message = "cloudflare_admin_emails is trimmed and lower-cased"
  }
  assert {
    condition     = contains([for i in local.cloudflare_root_allow_include : try(i.email.email, "")], "b@example.com")
    error_message = "the Access policy includes the cloudflare_admin_emails addresses"
  }
}

run "both_names_merge_without_duplicates" {
  command = plan

  variables {
    cloudflare_zone_id      = "0123456789abcdef0123456789abcdef"
    cloudflare_account_id   = "fedcba9876543210fedcba9876543210"
    cloudflare_hostname     = "factory.example.com"
    ingress_mode            = "cloudflare"
    cloudflare_admin_emails = "a@example.com"
    admin_emails            = "A@example.com,b@example.com"
  }

  expect_failures = [check.admin_emails_deprecated]

  assert {
    condition     = join(",", local.cloudflare_admin_email_list) == "a@example.com,b@example.com"
    error_message = "the two lists merge and de-duplicate"
  }
}

# Criterion 3: no FACTORY_ADMIN_EMAILS entry in the control-plane task definition, with either name set.
run "control_plane_has_no_admin_emails_env" {
  command = plan

  variables {
    control_plane_image      = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
    gatekeeper_ingress_image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
    gatekeeper_egress_image  = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
    console_image            = "123456789012.dkr.ecr.us-example-1.amazonaws.com/console:example"
    cloudflare_admin_emails  = "b@example.com"
  }

  assert {
    condition     = !strcontains(aws_ecs_task_definition.control_plane[0].container_definitions, "FACTORY_ADMIN_EMAILS")
    error_message = "the control-plane task definition has no FACTORY_ADMIN_EMAILS entry"
  }
  assert {
    condition     = strcontains(aws_ecs_task_definition.control_plane[0].container_definitions, "FACTORY_ACCESS_TEAM_DOMAIN")
    error_message = "the assertion is meaningful: neighbouring entries are still present"
  }
}

run "control_plane_has_no_admin_emails_env_with_alias" {
  command = plan

  variables {
    control_plane_image      = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
    gatekeeper_ingress_image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
    gatekeeper_egress_image  = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
    console_image            = "123456789012.dkr.ecr.us-example-1.amazonaws.com/console:example"
    admin_emails             = "a@example.com"
  }

  expect_failures = [check.admin_emails_deprecated]

  assert {
    condition     = !strcontains(aws_ecs_task_definition.control_plane[0].container_definitions, "FACTORY_ADMIN_EMAILS")
    error_message = "the deprecated alias is never passed to the control plane"
  }
}

# Criterion 4: with no Cloudflare zone, the variables affect nothing but the (removed) environment entry.
run "no_zone_no_cloudflare_effect" {
  command = plan

  variables {
    cloudflare_admin_emails = "b@example.com"
    admin_emails            = "a@example.com"
  }

  expect_failures = [check.admin_emails_deprecated]

  assert {
    condition     = local.cloudflare_enabled == false && length(cloudflare_zero_trust_access_application.factory) == 0
    error_message = "no Cloudflare resource is planned without a zone, so neither variable changes any other resource"
  }
}
