# R5 (GAP-484): the operator hears when a service or the outbound host stops. Every alarm exists in every install and shows
# in CloudWatch; it also notifies var.alarm_topic_arn when that is set. The outbound host's own alarms are in egress.tf.
locals {
  alarm_actions = var.alarm_topic_arn == "" ? [] : [var.alarm_topic_arn]
  alarm_services = !local.images_ready ? toset([]) : toset(concat(
    ["control-plane", "gatekeeper-egress", "gatekeeper-ingress"],
    var.console_image != "" ? ["console"] : [],
    local.garrison_on ? ["garrison"] : [],
  ))
}

# Each running task reports CPU once a minute, so the number of samples is the number of running tasks. This metric is free
# and needs no Container Insights, which Starter leaves off. No samples at all means no task.
resource "aws_cloudwatch_metric_alarm" "service_running" {
  for_each            = local.alarm_services
  alarm_name          = "${local.name}-${each.key}-not-running"
  alarm_description   = "No ${each.key} task has run for 5 minutes."
  namespace           = "AWS/ECS"
  metric_name         = "CPUUtilization"
  statistic           = "SampleCount"
  period              = 60
  evaluation_periods  = 5
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  dimensions          = { ClusterName = aws_ecs_cluster.factory.name, ServiceName = each.key }
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# Server errors at the load balancer. An install behind the Cloudflare tunnel has none; no metric counts
# its server errors yet (GAP-484).
resource "aws_cloudwatch_metric_alarm" "front_door_errors" {
  for_each            = local.alb_enabled ? { target = "HTTPCode_Target_5XX_Count", balancer = "HTTPCode_ELB_5XX_Count" } : {}
  alarm_name          = "${local.name}-front-door-5xx-${each.key}"
  alarm_description   = "More than 20 server errors in 5 minutes, twice in a row (${each.key})."
  namespace           = "AWS/ApplicationELB"
  metric_name         = each.value
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 2
  threshold           = 20
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = { LoadBalancer = aws_lb.factory[0].arn_suffix }
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# A refused read of a factory secret. Needs a CloudTrail trail in the account that records management events; without one
# the rule never matches. The topic's policy must let events.amazonaws.com publish.
resource "aws_cloudwatch_event_rule" "secret_read_denied" {
  count       = var.alarm_topic_arn == "" ? 0 : 1
  name        = "${local.name}-secret-read-denied"
  description = "A read of a factory secret was refused"
  state       = "ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS"
  event_pattern = jsonencode({
    source        = ["aws.secretsmanager"]
    "detail-type" = ["AWS API Call via CloudTrail"]
    detail = {
      eventName         = ["GetSecretValue", "BatchGetSecretValue"]
      errorCode         = [{ prefix = "AccessDenied" }]
      requestParameters = { secretId = [{ prefix = "factory/${var.environment}/" }, { prefix = "${local.secret_arn}/" }] }
    }
  })
}

resource "aws_cloudwatch_event_target" "secret_read_denied" {
  count = var.alarm_topic_arn == "" ? 0 : 1
  rule  = aws_cloudwatch_event_rule.secret_read_denied[0].name
  arn   = var.alarm_topic_arn
}

# What the services count about themselves (SERVICE_METRICS in packages/inspector/src/metrics.ts). The collector sidecar
# publishes to its fixed namespace with dimensions of its own, so each alarm sums the metric over all of them with a Metrics
# Insights query. The collector does not publish a counter's first increase, so a single event may pass unseen; one that
# repeats does not. Nothing published means nothing went wrong.
locals {
  service_metric_alarms = {
    ledger-checkpoint-failed = { metric = "factory.ledger.checkpoint.failures", threshold = 0, says = "A ledger checkpoint could not be written to the write-once bucket." }
    events-dropped           = { metric = "factory.events.dropped", threshold = 0, says = "The event bus did not take an event." }
    ledger-unavailable       = { metric = "factory.ledger.unavailable", threshold = 0, says = "The gatekeeper-egress could not reach the ledger, so it stopped agents' calls." }
    model-errors             = { metric = "factory.model.errors", threshold = 20, says = "More than 20 model calls failed at the provider in 5 minutes." }
  }
}

resource "aws_cloudwatch_metric_alarm" "service_metric" {
  for_each            = local.service_metric_alarms
  alarm_name          = "${local.name}-${each.key}"
  alarm_description   = each.value.says
  evaluation_periods  = 1
  threshold           = each.value.threshold
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
  metric_query {
    id          = "total"
    period      = 300
    return_data = true
    expression  = "SELECT SUM(\"${each.value.metric}\") FROM \"ECS/AWSOTel/Application\""
  }
}
