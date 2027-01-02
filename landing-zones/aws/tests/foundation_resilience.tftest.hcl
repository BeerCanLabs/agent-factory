# R5 (GAP-484): health, rollback and alarms in the plan.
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

run "starter_behind_the_tunnel" {
  command = plan
  variables {
    console_image            = "123456789012.dkr.ecr.us-example-1.amazonaws.com/factory-console:example"
    az_count                           = 1
    egress_mode                        = "dual_homed"
    vpc_endpoints_mode                 = "minimal"
    enable_container_insights          = false
    enable_public_alb                  = false
    enable_waf                         = false
    enable_cloudflare_tunnel           = true
    cloudflare_tunnel_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
  }
  assert {
    condition     = toset(keys(aws_cloudwatch_metric_alarm.service_running)) == toset(["control-plane", "gatekeeper-egress", "gatekeeper-ingress", "console"])
    error_message = "a running alarm for every service, without Container Insights"
  }
  assert {
    condition     = alltrue([for a in aws_cloudwatch_metric_alarm.service_running : a.treat_missing_data == "breaching" && a.statistic == "SampleCount" && length(a.alarm_actions == null ? [] : tolist(a.alarm_actions)) == 0])
    error_message = "a stopped service alarms, and nobody is notified until a topic is set"
  }
  assert {
    condition     = toset([for a in aws_cloudwatch_metric_alarm.service_metric : one(a.metric_query).expression]) == toset([for m in ["factory.ledger.checkpoint.failures", "factory.events.dropped", "factory.ledger.unavailable", "factory.model.errors"] : "SELECT SUM(\"${m}\") FROM \"ECS/AWSOTel/Application\""]) && alltrue([for a in aws_cloudwatch_metric_alarm.service_metric : a.treat_missing_data == "notBreaching"])
    error_message = "an alarm for each metric the services count about themselves"
  }
  assert {
    condition     = can(regex("^cloudflare/cloudflared@sha256:[0-9a-f]{64}$", var.cloudflared_image))
    error_message = "the tunnel sidecar is pinned by digest"
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.front_door_errors) == 0 && length(aws_cloudwatch_event_rule.secret_read_denied) == 0
    error_message = "no load balancer, no load-balancer alarm; no topic, no event rule"
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.egress_host_reboot) == 1 && aws_ssm_maintenance_window.egress_host_patch[0].schedule == "cron(0 3 ? * SUN *)" && aws_ssm_maintenance_window.egress_host_patch[0].schedule_timezone == "UTC"
    error_message = "the outbound host is rebooted when it hangs and patched weekly"
  }
  assert {
    condition     = alltrue([for s in [aws_ecs_service.control_plane[0], aws_ecs_service.gatekeeper_egress[0], aws_ecs_service.gatekeeper_ingress[0], aws_ecs_service.console[0]] : s.deployment_circuit_breaker[0].enable && s.deployment_circuit_breaker[0].rollback])
    error_message = "every service rolls back"
  }
}

run "enterprise_with_a_topic" {
  command = plan
  variables {
    console_image            = "123456789012.dkr.ecr.us-example-1.amazonaws.com/factory-console:example"
    az_count           = 3
    egress_mode        = "nat"
    vpc_endpoints_mode = "all"
    alarm_topic_arn    = "arn:aws:sns:us-example-1:123456789012:factory-alarms"
  }
  assert {
    condition     = alltrue([for a in aws_cloudwatch_metric_alarm.service_running : a.alarm_actions == toset(["arn:aws:sns:us-example-1:123456789012:factory-alarms"])]) && length(aws_cloudwatch_metric_alarm.front_door_errors) == 2 && length(aws_cloudwatch_event_rule.secret_read_denied) == 1
    error_message = "alarms notify the operator's topic"
  }
  assert {
    condition     = anytrue([for c in aws_ecs_service.gatekeeper_egress[0].capacity_provider_strategy : c.capacity_provider == "FARGATE" && c.base == 1]) && aws_ecs_service.gatekeeper_egress[0].desired_count == 1
    error_message = "the one gatekeeper-egress task is on demand"
  }
  assert {
    condition     = length(aws_ssm_maintenance_window.egress_host_patch) == 0 && length(aws_cloudwatch_metric_alarm.egress_host_reboot) == 0
    error_message = "no outbound host, nothing to patch"
  }
}

run "a_wrong_topic_is_refused" {
  command = plan
  variables {
    alarm_topic_arn = "factory-alarms"
  }
  expect_failures = [var.alarm_topic_arn]
}
