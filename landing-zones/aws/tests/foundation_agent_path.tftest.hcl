# E6 (GAP-480): on every tier and in every endpoint mode the agent and add-on subnets have no default route and no open
# rule, and the endpoints a task needs to start exist. "off" is the old name for "minimal" (upgrade of an older install).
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

run "starter" {
  command = plan
  variables {
    az_count           = 1
    egress_mode        = "dual_homed"
    vpc_endpoints_mode = "minimal"
  }
  assert {
    condition     = length(aws_route_table.agents.route) == 0
    error_message = "the agents route table must have no route of its own"
  }
  assert {
    condition     = !anytrue([for e in aws_security_group.agents.egress : contains(e.cidr_blocks == null ? [] : tolist(e.cidr_blocks), "0.0.0.0/0")]) && !anytrue([for e in aws_security_group.addons[0].egress : contains(e.cidr_blocks == null ? [] : tolist(e.cidr_blocks), "0.0.0.0/0")])
    error_message = "agent and add-on security groups must have no open rule"
  }
  assert {
    condition     = length(setsubtract(["ecr.api", "ecr.dkr", "logs", "secretsmanager"], keys(aws_vpc_endpoint.interface))) == 0
    error_message = "the start-up endpoints must exist in every mode"
  }
  assert {
    condition     = alltrue([for g in aws_security_group.egress_host : !anytrue([for i in g.ingress : length(i.cidr_blocks == null ? [] : tolist(i.cidr_blocks)) > 0])])
    error_message = "the outbound host admits platform services by group only"
  }
}

run "standard" {
  command = plan
  variables {
    az_count           = 2
    egress_mode        = "dual_homed"
    vpc_endpoints_mode = "minimal"
  }
  assert {
    condition     = length(aws_route_table.agents.route) == 0
    error_message = "the agents route table must have no route of its own"
  }
  assert {
    condition     = !anytrue([for e in aws_security_group.agents.egress : contains(e.cidr_blocks == null ? [] : tolist(e.cidr_blocks), "0.0.0.0/0")]) && !anytrue([for e in aws_security_group.addons[0].egress : contains(e.cidr_blocks == null ? [] : tolist(e.cidr_blocks), "0.0.0.0/0")])
    error_message = "agent and add-on security groups must have no open rule"
  }
  assert {
    condition     = length(setsubtract(["ecr.api", "ecr.dkr", "logs", "secretsmanager"], keys(aws_vpc_endpoint.interface))) == 0
    error_message = "the start-up endpoints must exist in every mode"
  }
  assert {
    condition     = alltrue([for g in aws_security_group.egress_host : !anytrue([for i in g.ingress : length(i.cidr_blocks == null ? [] : tolist(i.cidr_blocks)) > 0])])
    error_message = "the outbound host admits platform services by group only"
  }
}

run "older_install_off" {
  command = plan
  variables {
    az_count           = 1
    egress_mode        = "dual_homed"
    vpc_endpoints_mode = "off"
  }
  assert {
    condition     = length(aws_route_table.agents.route) == 0
    error_message = "the agents route table must have no route of its own"
  }
  assert {
    condition     = !anytrue([for e in aws_security_group.agents.egress : contains(e.cidr_blocks == null ? [] : tolist(e.cidr_blocks), "0.0.0.0/0")]) && !anytrue([for e in aws_security_group.addons[0].egress : contains(e.cidr_blocks == null ? [] : tolist(e.cidr_blocks), "0.0.0.0/0")])
    error_message = "agent and add-on security groups must have no open rule"
  }
  assert {
    condition     = length(setsubtract(["ecr.api", "ecr.dkr", "logs", "secretsmanager"], keys(aws_vpc_endpoint.interface))) == 0
    error_message = "the start-up endpoints must exist in every mode"
  }
  assert {
    condition     = alltrue([for g in aws_security_group.egress_host : !anytrue([for i in g.ingress : length(i.cidr_blocks == null ? [] : tolist(i.cidr_blocks)) > 0])])
    error_message = "the outbound host admits platform services by group only"
  }
}

run "minimal_with_nat" {
  command = plan
  variables {
    az_count           = 2
    egress_mode        = "nat"
    vpc_endpoints_mode = "minimal"
  }
  assert {
    condition     = length(aws_route_table.agents.route) == 0
    error_message = "the agents route table must have no route of its own"
  }
  assert {
    condition     = !anytrue([for e in aws_security_group.agents.egress : contains(e.cidr_blocks == null ? [] : tolist(e.cidr_blocks), "0.0.0.0/0")]) && !anytrue([for e in aws_security_group.addons[0].egress : contains(e.cidr_blocks == null ? [] : tolist(e.cidr_blocks), "0.0.0.0/0")])
    error_message = "agent and add-on security groups must have no open rule"
  }
  assert {
    condition     = length(setsubtract(["ecr.api", "ecr.dkr", "logs", "secretsmanager"], keys(aws_vpc_endpoint.interface))) == 0
    error_message = "the start-up endpoints must exist in every mode"
  }
  assert {
    condition     = alltrue([for g in aws_security_group.egress_host : !anytrue([for i in g.ingress : length(i.cidr_blocks == null ? [] : tolist(i.cidr_blocks)) > 0])])
    error_message = "the outbound host admits platform services by group only"
  }
}

run "enterprise" {
  command = plan
  variables {
    az_count           = 3
    egress_mode        = "nat"
    vpc_endpoints_mode = "all"
  }
  assert {
    condition     = length(aws_route_table.agents.route) == 0
    error_message = "the agents route table must have no route of its own"
  }
  assert {
    condition     = !anytrue([for e in aws_security_group.agents.egress : contains(e.cidr_blocks == null ? [] : tolist(e.cidr_blocks), "0.0.0.0/0")]) && !anytrue([for e in aws_security_group.addons[0].egress : contains(e.cidr_blocks == null ? [] : tolist(e.cidr_blocks), "0.0.0.0/0")])
    error_message = "agent and add-on security groups must have no open rule"
  }
  assert {
    condition     = length(setsubtract(["ecr.api", "ecr.dkr", "logs", "secretsmanager"], keys(aws_vpc_endpoint.interface))) == 0
    error_message = "the start-up endpoints must exist in every mode"
  }
  assert {
    condition     = alltrue([for g in aws_security_group.egress_host : !anytrue([for i in g.ingress : length(i.cidr_blocks == null ? [] : tolist(i.cidr_blocks)) > 0])])
    error_message = "the outbound host admits platform services by group only"
  }
}
