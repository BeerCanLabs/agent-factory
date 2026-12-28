# Private network defaults: VPC flow logs and a WAF on the only public listener.

resource "aws_cloudwatch_log_group" "flow_logs" {
  count             = var.enable_flow_logs ? 1 : 0
  name              = "/vpc/${local.name}/flow-logs"
  retention_in_days = 30
}

resource "aws_iam_role" "flow_logs" {
  count = var.enable_flow_logs ? 1 : 0
  name  = "${local.name}-flow-logs"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "vpc-flow-logs.amazonaws.com" }, Action = "sts:AssumeRole", Condition = { StringEquals = { "aws:SourceAccount" = var.account_id } } }]
  })
}

resource "aws_iam_role_policy" "flow_logs" {
  count = var.enable_flow_logs ? 1 : 0
  role  = aws_iam_role.flow_logs[0].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"], Resource = "${aws_cloudwatch_log_group.flow_logs[0].arn}:*" }]
  })
}

resource "aws_flow_log" "vpc" {
  count           = var.enable_flow_logs ? 1 : 0
  # Default mode: the factory VPC (as before). Existing-VPC mode: the island only, never the operator's VPC.
  vpc_id          = local.agents_vpc_id
  traffic_type    = "ALL"
  log_destination = aws_cloudwatch_log_group.flow_logs[0].arn
  iam_role_arn    = aws_iam_role.flow_logs[0].arn
}

resource "aws_wafv2_web_acl" "alb" {
  count = var.enable_waf ? 1 : 0
  name  = "${local.name}-alb"
  scope = "REGIONAL"
  default_action {
    allow {}
  }
  dynamic "rule" {
    for_each = { AWSManagedRulesAmazonIpReputationList = 1, AWSManagedRulesKnownBadInputsRuleSet = 2, AWSManagedRulesCommonRuleSet = 3 }
    content {
      name     = rule.key
      priority = rule.value
      override_action {
        none {}
      }
      statement {
        managed_rule_group_statement {
          vendor_name = "AWS"
          name        = rule.key
          # Webhook and MCP bodies are often larger than 8 KB; count instead of block the body-size rule.
          dynamic "rule_action_override" {
            for_each = rule.key == "AWSManagedRulesCommonRuleSet" ? ["SizeRestrictions_BODY"] : []
            content {
              name = rule_action_override.value
              action_to_use {
                count {}
              }
            }
          }
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = rule.key
        sampled_requests_enabled   = true
      }
    }
  }
  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${local.name}-alb"
    sampled_requests_enabled   = true
  }
}

resource "aws_wafv2_web_acl_association" "alb" {
  count        = var.enable_waf && local.alb_enabled ? 1 : 0
  resource_arn = aws_lb.factory[0].arn
  web_acl_arn  = aws_wafv2_web_acl.alb[0].arn
}

# E6 (GAP-482): DNS lookups made in the agents' VPC are logged, in every tier. Default and island placement share that VPC
# with the services, so theirs are logged too; placement existing logs the island only, never the operator's VPC.
# The /aws/vendedlogs/ prefix lets the DNS service write without an account-wide log resource policy.
resource "aws_cloudwatch_log_group" "dns" {
  name              = "/aws/vendedlogs/route53resolver/${local.name}"
  retention_in_days = 30
}

resource "aws_route53_resolver_query_log_config" "agents" {
  name            = "${local.name}-agents"
  destination_arn = aws_cloudwatch_log_group.dns.arn
}

resource "aws_route53_resolver_query_log_config_association" "agents" {
  resolver_query_log_config_id = aws_route53_resolver_query_log_config.agents.id
  resource_id                  = local.agents_vpc_id
}

# Opt-in detection of data carried in DNS lookups (GAP-487). AWS bills a fixed hourly fee for each VPC, so it is off by
# default. The pinned AWS provider has no argument for this rule type, so CloudFormation makes it. Fail open: if the DNS
# firewall is unavailable, lookups still resolve.
resource "aws_cloudformation_stack" "dns_threat_detection" {
  count = var.dns_threat_detection == "off" ? 0 : 1
  name  = "${local.name}-dns-threat-detection"
  template_body = jsonencode({
    AWSTemplateFormatVersion = "2010-09-09"
    Resources = {
      Rules = {
        Type = "AWS::Route53Resolver::FirewallRuleGroup"
        Properties = {
          Name = "${local.name}-dns-threat-detection"
          FirewallRules = [for i, kind in ["DNS_TUNNELING", "DGA"] : merge({
            Priority            = 100 + i
            DnsThreatProtection = kind
            ConfidenceThreshold = "HIGH"
            Action              = upper(var.dns_threat_detection)
          }, var.dns_threat_detection == "block" ? { BlockResponse = "NODATA" } : {})]
        }
      }
      Association = {
        Type = "AWS::Route53Resolver::FirewallRuleGroupAssociation"
        Properties = {
          FirewallRuleGroupId = { Ref = "Rules" }
          Priority            = 101
          VpcId               = local.agents_vpc_id
        }
      }
    }
  })
}

resource "aws_route53_resolver_firewall_config" "agents" {
  count              = var.dns_threat_detection == "off" ? 0 : 1
  resource_id        = local.agents_vpc_id
  firewall_fail_open = "ENABLED"
}
