# Demo 2: AWS Starter, Standard and Enterprise plans, with Cloudflare Free off and on.
# Plan-only, mocked providers, example values only. Defaults stay today's no-tier shape.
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
  control_plane_image      = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
  gatekeeper_ingress_image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
  gatekeeper_egress_image  = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
}

# No-tier default: today's knobs, nine Interface endpoints, Insights on, public ALB on, tunnel off.
run "no_tier_default_unchanged" {
  command = plan

  assert {
    condition     = var.az_count == 2 && var.egress_mode == "dual_homed" && var.vpc_endpoints_mode == "all" && var.enable_container_insights && var.enable_public_alb && !var.enable_cloudflare_tunnel && var.cloudflare_tunnel_token_secret_arn == "" && var.enable_waf && var.enable_flow_logs
    error_message = "no-tier defaults must stay az_count 2, dual_homed, endpoints all, Insights/ALB/WAF/flow logs on, tunnel off"
  }
  assert {
    condition     = toset(keys(aws_vpc_endpoint.interface)) == toset(["ecr.api", "ecr.dkr", "secretsmanager", "logs", "bedrock-runtime", "sts", "ecs", "ssm", "monitoring"])
    error_message = "no-tier default keeps the nine Interface endpoints"
  }
  assert {
    condition     = aws_vpc_endpoint.s3.vpc_endpoint_type != "Interface" && length(aws_vpc_endpoint.s3_services) == 1 && length(aws_vpc_endpoint.dynamodb) == 1
    error_message = "gateway endpoints stay enabled"
  }
  assert {
    condition     = one([for s in aws_ecs_cluster.factory.setting : s.value if s.name == "containerInsights"]) == "enabled"
    error_message = "Container Insights stays enabled at the default"
  }
  assert {
    condition     = length(aws_lb.factory) == 1 && length(aws_lb_listener.https) == 1 && length(aws_wafv2_web_acl.alb) == 1
    error_message = "no-tier default keeps the public ALB, HTTPS listener and WAF"
  }
  assert {
    condition     = length(aws_nat_gateway.egress) == 0
    error_message = "no-tier default plans no NAT gateway"
  }
  assert {
    condition     = aws_ecs_task_definition.control_plane[0].cpu == "1024" && aws_ecs_task_definition.control_plane[0].memory == "2048"
    error_message = "no-tier default keeps the 1 vCPU / 2 GiB control plane"
  }
  assert {
    condition     = aws_ecs_task_definition.gatekeeper_ingress[0].cpu == "256" && !var.enable_cloudflare_tunnel
    error_message = "no-tier default has no cloudflared sidecar"
  }
}

run "starter" {
  command = plan

  variables {
    az_count                              = 1
    control_plane_cpu                     = 512
    control_plane_memory                  = 1024
    egress_mode                           = "dual_homed"
    vpc_endpoints_mode                    = "off"
    enable_waf                            = false
    enable_container_insights             = false
    enable_flow_logs                      = false
    control_plane_outbound_via_gatekeeper = true
    control_plane_tunnel_hosts            = ["ecr.api.example.amazonaws.com"]
  }

  assert {
    condition     = length(aws_subnet.service) == 1 && length(aws_subnet.agents) == 1 && length(aws_efs_mount_target.ledger) == 1
    error_message = "Starter places service, agents and EFS in one AZ"
  }
  assert {
    condition     = toset(keys(aws_vpc_endpoint.interface)) == toset(["ecr.api", "ecr.dkr", "logs", "secretsmanager"])
    error_message = "Starter has only the start-up Interface endpoints"
  }
  assert {
    condition     = aws_vpc_endpoint.s3.vpc_endpoint_type != "Interface" && length(aws_vpc_endpoint.s3_services) == 1 && length(aws_vpc_endpoint.dynamodb) == 1
    error_message = "Starter keeps the free S3 and DynamoDB gateway endpoints"
  }
  assert {
    condition     = length(aws_nat_gateway.egress) == 0 && length(aws_route.service_default_dual_homed) == 1
    error_message = "Starter uses dual-homed egress and no NAT"
  }
  assert {
    condition     = length(aws_wafv2_web_acl.alb) == 0 && length(aws_flow_log.vpc) == 0 && one([for s in aws_ecs_cluster.factory.setting : s.value if s.name == "containerInsights"]) == "disabled"
    error_message = "Starter turns WAF, flow logs and Container Insights off"
  }
  assert {
    condition     = aws_ecs_task_definition.control_plane[0].cpu == "512"
    error_message = "Starter control plane is 0.5 vCPU"
  }
  assert {
    condition     = length(aws_lb.factory) == 1
    error_message = "Starter with Cloudflare Free off keeps the public ALB"
  }
  assert {
    condition     = aws_ecs_service.control_plane[0].network_configuration[0].assign_public_ip == false && aws_ecs_service.gatekeeper_ingress[0].network_configuration[0].assign_public_ip == false
    error_message = "Starter Fargate tasks get no public IP"
  }
  assert {
    condition     = length(local.control_plane_outbound_proxy_env) == 2
    error_message = "Starter sends control-plane outbound HTTPS through the gatekeeper-egress"
  }
}

run "starter_cloudflare_free" {
  command = plan

  variables {
    az_count                              = 1
    control_plane_cpu                     = 512
    control_plane_memory                  = 1024
    egress_mode                           = "dual_homed"
    vpc_endpoints_mode                    = "minimal"
    enable_waf                            = false
    enable_container_insights             = false
    enable_flow_logs                      = false
    enable_cloudflare_tunnel              = true
    enable_public_alb                     = false
    cloudflare_tunnel_token_secret_arn    = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
    control_plane_outbound_via_gatekeeper = true
    control_plane_tunnel_hosts            = ["ecr.api.example.amazonaws.com"]
  }

  assert {
    condition     = length(aws_lb.factory) == 0 && length(aws_lb_listener.https) == 0 && length(aws_wafv2_web_acl_association.alb) == 0
    error_message = "Starter with Cloudflare Free omits the public ALB, its listeners and the WAF association"
  }
  assert {
    condition     = var.enable_cloudflare_tunnel && aws_ecs_task_definition.gatekeeper_ingress[0].cpu == "512" && var.cloudflare_tunnel_token_secret_arn != ""
    error_message = "Starter with Cloudflare Free runs cloudflared as a sidecar on gatekeeper-ingress and reads the installer-written Secrets Manager ARN"
  }
  assert {
    condition     = contains(keys(aws_service_discovery_service.svc), "console")
    error_message = "tunnel mode registers the console in Cloud Map so the origin stays valid across task restarts"
  }
}

run "standard" {
  command = plan

  variables {
    az_count                  = 2
    egress_mode               = "dual_homed"
    vpc_endpoints_mode        = "minimal"
    enable_waf                = true
    enable_container_insights = true
    enable_flow_logs          = true
  }

  assert {
    condition     = length(aws_subnet.service) == 2 && length(aws_subnet.agents) == 2
    error_message = "Standard spans 2 AZs"
  }
  assert {
    condition     = length(aws_vpc_endpoint.interface) == 4 && aws_vpc_endpoint.s3.vpc_endpoint_type != "Interface" && length(aws_vpc_endpoint.dynamodb) == 1
    error_message = "Standard has only the start-up Interface endpoints and keeps gateway endpoints"
  }
  assert {
    condition     = length(aws_nat_gateway.egress) == 0 && length(aws_wafv2_web_acl.alb) == 1 && length(aws_flow_log.vpc) == 1 && one([for s in aws_ecs_cluster.factory.setting : s.value if s.name == "containerInsights"]) == "enabled"
    error_message = "Standard uses dual-homed egress with WAF, flow logs and Insights on"
  }
  assert {
    condition     = length(aws_lb.factory) == 1
    error_message = "Standard with Cloudflare Free off keeps the public ALB"
  }
}

run "standard_cloudflare_free" {
  command = plan

  variables {
    az_count                           = 2
    egress_mode                        = "dual_homed"
    vpc_endpoints_mode                 = "minimal"
    enable_waf                         = false
    enable_container_insights          = true
    enable_flow_logs                   = true
    enable_cloudflare_tunnel           = true
    enable_public_alb                  = false
    cloudflare_tunnel_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
  }

  assert {
    condition     = length(aws_lb.factory) == 0 && length(aws_wafv2_web_acl.alb) == 0
    error_message = "Standard with Cloudflare Free omits the public ALB and WAF"
  }
  assert {
    condition     = var.enable_cloudflare_tunnel && aws_ecs_task_definition.gatekeeper_ingress[0].cpu == "512"
    error_message = "Standard with Cloudflare Free runs the cloudflared sidecar"
  }
  assert {
    condition = (
      aws_vpc_security_group_egress_rule.service["dm_tunnel_tcp"].from_port == 7844 &&
      aws_vpc_security_group_egress_rule.service["dm_tunnel_tcp"].ip_protocol == "tcp" &&
      aws_vpc_security_group_egress_rule.service["dm_tunnel_udp"].from_port == 7844 &&
      aws_vpc_security_group_egress_rule.service["dm_tunnel_udp"].ip_protocol == "udp"
    )
    error_message = "Standard with Cloudflare Free lets gatekeeper-ingress reach Cloudflare Tunnel on TCP and UDP 7844"
  }
}

run "no_tier_default_has_no_tunnel_egress" {
  command = plan

  assert {
    condition     = !contains(keys(aws_vpc_security_group_egress_rule.service), "dm_tunnel_tcp") && !contains(keys(aws_vpc_security_group_egress_rule.service), "dm_tunnel_udp")
    error_message = "the default install does not open tunnel port 7844"
  }
}

run "enterprise" {
  command = plan

  variables {
    az_count                  = 3
    egress_mode               = "nat"
    vpc_endpoints_mode        = "all"
    enable_waf                = true
    enable_container_insights = true
    enable_flow_logs          = true
    control_plane_cpu         = 2048
    control_plane_memory      = 4096
  }

  assert {
    condition     = length(aws_subnet.service) == 3 && length(aws_nat_gateway.egress) == 3 && length(aws_eip.nat) == 3
    error_message = "Enterprise spans 3 AZs with 3 NAT gateways"
  }
  assert {
    condition     = length(aws_vpc_endpoint.interface) == 9 && length(aws_subnet.agents) == 3
    error_message = "Enterprise plans 9 Interface endpoints across 3 AZs"
  }
  assert {
    condition     = length(aws_wafv2_web_acl.alb) == 1 && one([for s in aws_ecs_cluster.factory.setting : s.value if s.name == "containerInsights"]) == "enabled" && length(aws_flow_log.vpc) == 1
    error_message = "Enterprise keeps WAF, Insights and flow logs"
  }
  assert {
    condition     = aws_ecs_task_definition.control_plane[0].cpu == "2048"
    error_message = "Enterprise control plane is 2 vCPU"
  }
}

run "enterprise_cloudflare_free" {
  command = plan

  variables {
    az_count                           = 3
    egress_mode                        = "nat"
    vpc_endpoints_mode                 = "all"
    enable_waf                         = true
    enable_container_insights          = true
    enable_flow_logs                   = true
    control_plane_cpu                  = 2048
    control_plane_memory               = 4096
    enable_cloudflare_tunnel           = true
    enable_public_alb                  = true
    cloudflare_tunnel_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
  }

  assert {
    condition     = length(aws_lb.factory) == 1 && length(aws_wafv2_web_acl.alb) == 1 && var.enable_waf
    error_message = "Enterprise with Cloudflare Free keeps the public ALB and WAF"
  }
  assert {
    condition     = var.enable_cloudflare_tunnel && aws_ecs_task_definition.gatekeeper_ingress[0].cpu == "512"
    error_message = "Enterprise with Cloudflare Free still runs the cloudflared sidecar"
  }
}

run "az_count_one_allowed_on_new_install" {
  command = plan

  variables {
    az_count = 1
  }

  assert {
    condition     = var.az_count == 1 && length(local.azs) == 1
    error_message = "az_count = 1 is valid on a new install"
  }
}

run "starter_cloudflare_example_outputs" {
  command = plan

  variables {
    environment                           = "rehearsal"
    ingress_mode                          = "open"
    ingress_cidrs                         = []
    ui_hostname                           = "app.example.com"
    factory_public_base_url               = "https://app.example.com"
    az_count                              = 1
    control_plane_cpu                     = 512
    control_plane_memory                  = 1024
    egress_mode                           = "dual_homed"
    vpc_endpoints_mode                    = "minimal"
    enable_waf                            = false
    enable_container_insights             = false
    enable_flow_logs                      = false
    enable_cloudflare_tunnel              = true
    enable_public_alb                     = false
    cloudflare_tunnel_token_secret_arn    = "arn:aws:secretsmanager:us-east-1:123456789012:secret:factory/rehearsal/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
    control_plane_outbound_via_gatekeeper = true
    control_plane_tunnel_hosts = [
      "ecr.api.us-east-1.amazonaws.com",
      "secretsmanager.us-east-1.amazonaws.com",
      "logs.us-east-1.amazonaws.com",
      "sts.us-east-1.amazonaws.com",
      "bedrock-runtime.us-east-1.amazonaws.com",
    ]
  }

  assert {
    condition     = output.cloudflare_tunnel_enabled && !output.public_alb_enabled && output.vpc_endpoints_mode == "minimal" && output.alb_dns_name == ""
    error_message = "Starter + Cloudflare Free outputs report tunnel on, public ALB off, start-up endpoints only, and an empty ALB DNS name"
  }
  assert {
    condition     = output.cloudflare_tunnel_token_secret_arn == var.cloudflare_tunnel_token_secret_arn
    error_message = "the tunnel token secret ARN is exported; the token value is never an output"
  }
}

run "starter_cloud_native_waf" {
  command = plan

  variables {
    az_count                  = 1
    control_plane_cpu         = 512
    control_plane_memory      = 1024
    egress_mode               = "dual_homed"
    vpc_endpoints_mode        = "minimal"
    enable_waf                = true
    enable_public_alb         = true
    enable_cloudflare_tunnel  = false
    enable_container_insights = false
    enable_flow_logs          = false
  }

  assert {
    condition     = var.az_count == 1 && var.enable_waf && length(aws_wafv2_web_acl.alb) == 1 && length(aws_wafv2_web_acl_association.alb) == 1 && length(aws_lb.factory) == 1
    error_message = "Starter may enable cloud-native AWS WAF on the public ALB"
  }
}

run "starter_cloudflare_waf" {
  command = plan

  variables {
    az_count                           = 1
    control_plane_cpu                  = 512
    control_plane_memory               = 1024
    vpc_endpoints_mode                 = "minimal"
    enable_waf                         = false
    enable_public_alb                  = false
    enable_cloudflare_tunnel           = true
    cloudflare_tunnel_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
  }

  assert {
    condition     = var.enable_cloudflare_tunnel && !var.enable_waf && length(aws_wafv2_web_acl.alb) == 0 && aws_ecs_task_definition.gatekeeper_ingress[0].cpu == "512"
    error_message = "Starter may enable Cloudflare Free tunnel WAF without AWS WAF"
  }
}

run "standard_cloudflare_waf_keeps_optional_aws_waf_off" {
  command = plan

  variables {
    az_count                           = 2
    vpc_endpoints_mode                 = "minimal"
    enable_waf                         = false
    enable_public_alb                  = false
    enable_cloudflare_tunnel           = true
    cloudflare_tunnel_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
  }

  assert {
    condition     = var.enable_cloudflare_tunnel && length(aws_wafv2_web_acl.alb) == 0
    error_message = "Standard may enable Cloudflare Free tunnel WAF with AWS WAF off"
  }
  assert {
    condition = alltrue([
      contains(keys(aws_vpc_security_group_ingress_rule.rules), "cp_from_dm"),
      contains(keys(aws_vpc_security_group_ingress_rule.rules), "console_from_tunnel"),
      !contains(keys(aws_vpc_security_group_ingress_rule.rules), "cp_from_tunnel"),
      !contains(keys(aws_vpc_security_group_ingress_rule.rules), "cp_from_alb"),
      aws_vpc_security_group_ingress_rule.rules["cp_from_dm"].from_port == 8088,
      aws_vpc_security_group_ingress_rule.rules["cp_from_dm"].description == "API via Cloudflare tunnel sidecar; gatekeeper-ingress wake/handoff",
    ])
    error_message = "Standard Cloudflare omits the ALB, so control plane 8088 from gatekeeper-ingress is one rule"
  }
}

run "enterprise_cloudflare_waf_with_aws_waf" {
  command = plan

  variables {
    az_count                           = 3
    egress_mode                        = "nat"
    enable_waf                         = true
    enable_public_alb                  = true
    enable_cloudflare_tunnel           = true
    cloudflare_tunnel_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
    control_plane_cpu                  = 2048
    control_plane_memory               = 4096
  }

  assert {
    condition     = var.enable_cloudflare_tunnel && var.enable_waf && length(aws_lb.factory) == 1 && length(aws_wafv2_web_acl.alb) == 1
    error_message = "Enterprise may enable Cloudflare Free tunnel WAF and keep cloud-native AWS WAF"
  }
}

run "composable_mixed_options" {
  command = plan

  variables {
    az_count                           = 1
    vpc_endpoints_mode                 = "all"
    egress_mode                        = "nat"
    enable_waf                         = true
    enable_public_alb                  = true
    enable_cloudflare_tunnel           = true
    enable_container_insights          = false
    enable_flow_logs                   = true
    control_plane_cpu                  = 1024
    control_plane_memory               = 2048
    cloudflare_tunnel_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
  }

  assert {
    condition     = length(aws_subnet.service) == 1 && length(aws_vpc_endpoint.interface) == 9 && length(aws_nat_gateway.egress) == 1 && length(aws_wafv2_web_acl.alb) == 1 && var.enable_cloudflare_tunnel && !var.enable_container_insights && var.enable_flow_logs
    error_message = "option variables compose independently: 1 AZ, endpoints on, NAT, AWS WAF, tunnel, Insights off, flow logs on"
  }
}

run "tunnel_requires_secret_arn" {
  command = plan

  variables {
    enable_cloudflare_tunnel = true
  }

  expect_failures = [var.cloudflare_tunnel_token_secret_arn]
}
