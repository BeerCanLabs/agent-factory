# P3 (GAP-481): the console and Garrison run with their own identity and network rules.
mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = {
      names = ["us-example-1a", "us-example-1b", "us-example-1c"]
    }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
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
  mock_resource "aws_iam_policy" {
    defaults = { arn = "arn:aws:iam::123456789012:policy/example" }
  }
  mock_resource "aws_iam_instance_profile" {
    defaults = { arn = "arn:aws:iam::123456789012:instance-profile/example" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:us-example-1:123456789012:key/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::example-bucket" }
  }
  mock_resource "aws_efs_access_point" {
    defaults = { arn = "arn:aws:elasticfilesystem:us-example-1:123456789012:access-point/fsap-example" }
  }
  mock_resource "aws_cloudwatch_event_bus" {
    defaults = { arn = "arn:aws:events:us-example-1:123456789012:event-bus/example" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:us-example-1:123456789012:log-group:example" }
  }
  mock_resource "aws_wafv2_web_acl" {
    defaults = { arn = "arn:aws:wafv2:us-example-1:123456789012:regional/webacl/example/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:us-example-1:123456789012:task-definition/example:1" }
  }
  mock_resource "aws_efs_file_system" {
    defaults = { arn = "arn:aws:elasticfilesystem:us-example-1:123456789012:file-system/fs-example", id = "fs-example" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/EXAMPLE-AbCdEf" }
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
}

override_resource {
  target          = aws_iam_role.control_plane
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/control_plane" }
}

override_resource {
  target          = aws_iam_role.console
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/console" }
}

override_resource {
  target          = aws_iam_role.garrison[0]
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/garrison" }
}

override_resource {
  target          = aws_security_group.control_plane
  override_during = plan
  values          = { id = "sg-control_plane" }
}

override_resource {
  target          = aws_security_group.console
  override_during = plan
  values          = { id = "sg-console" }
}

override_resource {
  target          = aws_security_group.alb
  override_during = plan
  values          = { id = "sg-alb" }
}

override_resource {
  target          = aws_security_group.efs
  override_during = plan
  values          = { id = "sg-efs" }
}

override_resource {
  target          = aws_security_group.endpoints
  override_during = plan
  values          = { id = "sg-endpoints" }
}

override_resource {
  target          = aws_security_group.gatekeeper_ingress
  override_during = plan
  values          = { id = "sg-gatekeeper_ingress" }
}

override_resource {
  target          = aws_security_group.agents
  override_during = plan
  values          = { id = "sg-agents" }
}

override_resource {
  target          = aws_security_group.garrison[0]
  override_during = plan
  values          = { id = "sg-garrison" }
}

override_resource {
  target          = aws_security_group.addons[0]
  override_during = plan
  values          = { id = "sg-addons" }
}

override_resource {
  target          = aws_security_group.gatekeeper_egress
  override_during = plan
  values          = { id = "sg-gatekeeper_egress0" }
}

run "console_only" {
  command = plan
  variables {
    console_image            = "123456789012.dkr.ecr.us-example-1.amazonaws.com/factory-console:example"
  }

  assert {
    condition     = aws_ecs_task_definition.console[0].task_role_arn == "arn:aws:iam::123456789012:role/console" && aws_ecs_task_definition.control_plane[0].task_role_arn == "arn:aws:iam::123456789012:role/control_plane"
    error_message = "the console has its own task role"
  }
  assert {
    condition     = aws_ecs_service.console[0].network_configuration[0].security_groups == toset(["sg-console"])
    error_message = "the console has its own security group"
  }
  assert {
    condition     = toset([for r in aws_vpc_security_group_ingress_rule.rules : r.referenced_security_group_id if r.security_group_id == "sg-efs"]) == toset(["sg-control_plane"])
    error_message = "only the control plane reaches the ledger file system"
  }
  assert {
    condition     = alltrue([for r in aws_vpc_security_group_egress_rule.web : r.ip_protocol != "-1" && r.cidr_ipv4 != "0.0.0.0/0" && !(r.from_port <= 2049 && r.to_port >= 2049 && r.referenced_security_group_id != "sg-addons")])
    error_message = "the console and Garrison have no open rule and no file-system path"
  }

  assert {
    condition     = length(aws_iam_role.garrison) == 0 && length(aws_security_group.garrison) == 0
    error_message = "no Garrison identity unless Garrison runs"
  }
}

run "with_garrison" {
  command = plan
  variables {
    console_image            = "123456789012.dkr.ecr.us-example-1.amazonaws.com/factory-console:example"
    enable_garrison   = true
    garrison_image    = "123456789012.dkr.ecr.us-example-1.amazonaws.com/factory-garrison:example"
    garrison_hostname = "garrison.example.com"
  }

  assert {
    condition     = aws_ecs_task_definition.console[0].task_role_arn == "arn:aws:iam::123456789012:role/console" && aws_ecs_task_definition.control_plane[0].task_role_arn == "arn:aws:iam::123456789012:role/control_plane"
    error_message = "the console has its own task role"
  }
  assert {
    condition     = aws_ecs_service.console[0].network_configuration[0].security_groups == toset(["sg-console"])
    error_message = "the console has its own security group"
  }
  assert {
    condition     = toset([for r in aws_vpc_security_group_ingress_rule.rules : r.referenced_security_group_id if r.security_group_id == "sg-efs"]) == toset(["sg-control_plane"])
    error_message = "only the control plane reaches the ledger file system"
  }
  assert {
    condition     = alltrue([for r in aws_vpc_security_group_egress_rule.web : r.ip_protocol != "-1" && r.cidr_ipv4 != "0.0.0.0/0" && !(r.from_port <= 2049 && r.to_port >= 2049 && r.referenced_security_group_id != "sg-addons")])
    error_message = "the console and Garrison have no open rule and no file-system path"
  }

  assert {
    condition     = aws_ecs_task_definition.garrison[0].task_role_arn == "arn:aws:iam::123456789012:role/garrison" && aws_ecs_service.garrison[0].network_configuration[0].security_groups == toset(["sg-garrison"])
    error_message = "Garrison has its own task role and security group"
  }
}
