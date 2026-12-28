# Security group rules (existing-VPC mode and default): cross-peering rules use CIDRs, same-VPC rules keep references. Plan-only, mocked providers, example values only.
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
  account_id                       = "123456789012"
  ingress_mode                     = "cidrs"
  ingress_cidrs                    = ["192.0.2.0/24"]
  certificate_arn                  = "arn:aws:acm:us-example-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
  auth_hostname                    = "auth.example.com"
  api_hostname                     = "api.example.com"
  egress_mode                      = "nat"
  existing_vpc_id                  = "vpc-0example"
  existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
  existing_service_subnet_ids      = ["subnet-0s1", "subnet-0s2"]
  existing_service_route_table_ids = ["rtb-0s1", "rtb-0s2"]
  island_vpc_cidr                  = "10.99.0.0/16"
}

override_data {
  target = data.aws_vpc.existing[0]
  values = {
    cidr_block = "10.0.0.0/16"
    cidr_block_associations = [
      { association_id = "a-0", cidr_block = "10.0.0.0/16", state = "associated" },
      { association_id = "a-1", cidr_block = "10.50.0.0/16", state = "associated" },
    ]
    enable_dns_support   = true
    enable_dns_hostnames = true
  }
}
override_data {
  target = data.aws_route_table.existing_service[0]
  values = { associations = [{ main = false, route_table_association_id = "a-1", subnet_id = "subnet-0s1", gateway_id = "" }], routes = [{ cidr_block = "0.0.0.0/0", gateway_id = "", nat_gateway_id = "nat-0example", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }] }
}
override_data {
  target = data.aws_route_table.existing_service[1]
  values = { associations = [{ main = false, route_table_association_id = "a-2", subnet_id = "subnet-0s2", gateway_id = "" }], routes = [{ cidr_block = "0.0.0.0/0", gateway_id = "", nat_gateway_id = "nat-0example", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }] }
}
override_data {
  target = data.aws_subnet.existing_edge[0]
  values = { availability_zone = "us-example-1a", cidr_block = "10.0.20.0/24" }
}
override_data {
  target = data.aws_subnet.existing_edge[1]
  values = { availability_zone = "us-example-1b", cidr_block = "10.0.21.0/24" }
}
override_data {
  target = data.aws_subnet.existing_service[0]
  values = { availability_zone = "us-example-1a", cidr_block = "10.0.0.0/24" }
}
override_data {
  target = data.aws_subnet.existing_service[1]
  values = { availability_zone = "us-example-1b", cidr_block = "10.0.1.0/24" }
}
override_resource {
  target          = aws_vpc.island[0]
  override_during = plan
  values          = { id = "vpc-island0", cidr_block = "10.99.0.0/16" }
}
override_resource {
  target          = aws_vpc_peering_connection.island[0]
  override_during = plan
  values          = { id = "pcx-example0" }
}
override_resource {
  target          = aws_vpc.factory[0]
  override_during = plan
  values          = { id = "vpc-factory0" }
}

# Known group ids at plan time, so each ingress rule's source (CIDR or group reference) resolves and can be asserted.
override_resource {
  target          = aws_security_group.alb
  override_during = plan
  values          = { id = "sg-alb0" }
}
override_resource {
  target          = aws_security_group.console
  override_during = plan
  values          = { id = "sg-console0" }
}
override_resource {
  target          = aws_security_group.control_plane
  override_during = plan
  values          = { id = "sg-control_plane0" }
}
override_resource {
  target          = aws_security_group.gatekeeper_egress
  override_during = plan
  values          = { id = "sg-gatekeeper_egress0" }
}
override_resource {
  target          = aws_security_group.gatekeeper_ingress
  override_during = plan
  values          = { id = "sg-gatekeeper_ingress0" }
}
override_resource {
  target          = aws_security_group.addons
  override_during = plan
  values          = { id = "sg-addons0" }
}
override_resource {
  target          = aws_security_group.agents
  override_during = plan
  values          = { id = "sg-agents0" }
}
override_resource {
  target          = aws_security_group.endpoints
  override_during = plan
  values          = { id = "sg-endpoints0" }
}
override_resource {
  target          = aws_security_group.efs
  override_during = plan
  values          = { id = "sg-efs0" }
}

run "mode_ingress_from_agents_uses_island_cidr" {
  command = plan

  assert {
    condition     = aws_vpc_security_group_ingress_rule.rules["cp_from_ag"].cidr_ipv4 == "10.99.0.0/16" && aws_vpc_security_group_ingress_rule.rules["cp_from_ag"].from_port == 8088 && aws_vpc_security_group_ingress_rule.rules["cp_from_ag"].referenced_security_group_id == null
    error_message = "cp_from_ag is island-CIDR ingress on 8088"
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.rules["gw_from_ag"].cidr_ipv4 == "10.99.0.0/16" && aws_vpc_security_group_ingress_rule.rules["gw_from_ag"].from_port == 8081 && aws_vpc_security_group_ingress_rule.rules["gw_from_ag"].referenced_security_group_id == null
    error_message = "gw_from_ag is island-CIDR ingress on 8081"
  }
}

run "mode_agent_egress_uses_service_subnet_cidrs" {
  command = plan

  assert {
    condition     = alltrue([for p in [8088, 8081] : anytrue([for e in aws_security_group.agents.egress : e.from_port == p && toset(coalesce(e.cidr_blocks, [])) == toset(["10.0.0.0/24", "10.0.1.0/24"]) && length(coalesce(e.security_groups, [])) == 0])])
    error_message = "agent egress to 8088 and 8081 is the service subnet CIDRs, not group references"
  }
  assert {
    condition     = anytrue([for e in aws_security_group.agents.egress : e.from_port == 443 && length(coalesce(e.cidr_blocks, [])) == 0 && length(coalesce(e.prefix_list_ids, [])) == 1])
    error_message = "agent egress to endpoints and S3 stays same-VPC (group reference and prefix list)"
  }
}

run "mode_endpoints_and_resolver_use_island_cidr" {
  command = plan

  assert {
    condition     = aws_vpc_security_group_ingress_rule.rules["ep_from_vpc"].cidr_ipv4 == "10.99.0.0/16"
    error_message = "ep_from_vpc uses the island CIDR"
  }
  assert {
    condition     = alltrue([for e in aws_security_group.agents.egress : e.from_port != 53 || toset(coalesce(e.cidr_blocks, [])) == toset(["10.99.0.2/32"])])
    error_message = "the resolver rule is the island CIDR's .2 address"
  }
  assert {
    condition     = alltrue([for k, r in aws_vpc_security_group_ingress_rule.rules : r.cidr_ipv4 != "0.0.0.0/0"]) && alltrue([for r in aws_vpc_security_group_ingress_rule.alb_from_proxy : r.cidr_ipv4 == "192.0.2.0/24"])
    error_message = "no ingress rule allows 0.0.0.0/0: every platform ingress rule is a group reference or the island CIDR, and the ALB rules are the allowed source"
  }
}

run "mode_vpc_rules_cover_primary_and_secondary_cidrs" {
  command = plan

  assert {
    condition = alltrue([for k in ["alb", "cp", "gw", "dm"] : (
      aws_vpc_security_group_egress_rule.service["${k}_vpc"].cidr_ipv4 == "10.0.0.0/16" &&
      aws_vpc_security_group_egress_rule.service["${k}_vpc_10_50_0_0_16"].cidr_ipv4 == "10.50.0.0/16"
    )])
    error_message = "alb, cp, gw and dm *_vpc rules cover both existing VPC CIDRs"
  }
  assert {
    condition     = length([for k in keys(aws_vpc_security_group_egress_rule.service) : k if startswith(k, "cp_vpc")]) == 2
    error_message = "the primary CIDR listed again as an association is not duplicated"
  }
  assert {
    condition = alltrue([for k, sg in {
      alb = "sg-alb0", cp = "sg-control_plane0", gw = "sg-gatekeeper_egress0", dm = "sg-gatekeeper_ingress0"
    } : aws_vpc_security_group_egress_rule.service["${k}_vpc"].security_group_id == sg && aws_vpc_security_group_egress_rule.service["${k}_vpc_10_50_0_0_16"].security_group_id == sg])
    error_message = "each *_vpc egress rule targets its own tier's security group"
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.rules["cp_from_ag"].security_group_id == "sg-control_plane0" && aws_vpc_security_group_ingress_rule.rules["gw_from_ag"].security_group_id == "sg-gatekeeper_egress0"
    error_message = "cp_from_ag targets the control plane SG and gw_from_ag the gatekeeper-egress SG"
  }
}

run "mode_non_associated_cidr_gets_no_rule" {
  command = plan

  override_data {
    target = data.aws_vpc.existing[0]
    values = {
      cidr_block = "10.0.0.0/16"
      cidr_block_associations = [
        { association_id = "a-0", cidr_block = "10.0.0.0/16", state = "associated" },
        { association_id = "a-1", cidr_block = "10.50.0.0/16", state = "associated" },
        { association_id = "a-2", cidr_block = "10.60.0.0/16", state = "disassociating" },
        { association_id = "a-3", cidr_block = "10.70.0.0/16", state = "failed" },
      ]
      enable_dns_support   = true
      enable_dns_hostnames = true
    }
  }

  assert {
    condition     = toset([for k, r in aws_vpc_security_group_egress_rule.service : r.cidr_ipv4 if endswith(k, "_vpc") || strcontains(k, "_vpc_")]) == toset(["10.0.0.0/16", "10.50.0.0/16"])
    error_message = "only associated CIDRs produce *_vpc rules"
  }
  assert {
    condition     = length([for k in keys(aws_vpc_security_group_egress_rule.service) : k if endswith(k, "_vpc") || strcontains(k, "_vpc_")]) == 8
    error_message = "four tiers times two associated CIDRs"
  }
}

run "default_rules_use_security_group_references" {
  command = plan

  variables {
    existing_vpc_id = null

    existing_edge_subnet_ids         = []
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    island_vpc_cidr                  = null
  }

  assert {
    condition = alltrue([for k in ["cp_from_ag", "gw_from_ag"] : (
      aws_vpc_security_group_ingress_rule.rules[k].cidr_ipv4 == null &&
      aws_vpc_security_group_ingress_rule.rules[k].referenced_security_group_id == "sg-agents0"
    )])
    error_message = "default mode cp_from_ag and gw_from_ag keep the agents SG reference and no CIDR"
  }
  assert {
    condition     = alltrue([for p in [8088, 8081] : anytrue([for e in aws_security_group.agents.egress : e.from_port == p && length(coalesce(e.security_groups, [])) == 1 && length(coalesce(e.cidr_blocks, [])) == 0])])
    error_message = "default mode agent egress to 8088 and 8081 keeps SG references"
  }
  assert {
    condition     = alltrue([for k in ["alb", "cp", "gw", "dm"] : contains(keys(aws_vpc_security_group_egress_rule.service), "${k}_vpc")]) && !contains(keys(aws_vpc_security_group_egress_rule.service), "cp_vpc_1")
    error_message = "default mode keeps one *_vpc rule per tier under the original keys"
  }
}

# §6.20 AS6 (GAP-540): an add-on is reached from the control-plane group and the gatekeeper-egress group, never the agents'.
run "default_addons_are_reached_from_the_gatekeeper_egress_never_an_agent" {
  command = plan

  variables {
    existing_vpc_id                  = null
    existing_edge_subnet_ids         = []
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    island_vpc_cidr                  = null
  }

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.addons_from_gatekeeper_egress[0].security_group_id == "sg-addons0" &&
      aws_vpc_security_group_ingress_rule.addons_from_gatekeeper_egress[0].referenced_security_group_id == "sg-gatekeeper_egress0" &&
      aws_vpc_security_group_ingress_rule.addons_from_gatekeeper_egress[0].cidr_ipv4 == null &&
      length(aws_vpc_security_group_ingress_rule.addons_from_gatekeeper_egress_cidr) == 0
    )
    error_message = "the gatekeeper-egress reaches add-ons by security group reference"
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.addons_from_console[0].referenced_security_group_id == "sg-control_plane0"
    error_message = "the console's rule is unchanged"
  }
  assert {
    condition     = alltrue([for e in aws_security_group.agents.egress : !contains(coalesce(e.security_groups, []), "sg-addons0")])
    error_message = "the agents' group has no way to an add-on"
  }
}

run "addons_off_opens_nothing" {
  command = plan

  variables {
    existing_vpc_id                  = null
    existing_edge_subnet_ids         = []
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    island_vpc_cidr                  = null
    enable_addon_services            = false
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.addons_from_gatekeeper_egress) == 0 && length(aws_vpc_security_group_ingress_rule.addons_from_gatekeeper_egress_cidr) == 0 && length(local.addon_gatekeeper_env) == 0
    error_message = "with add-ons off nothing is opened or set"
  }
}

run "default_alb_keeps_wake_rule_from_ingress" {
  command = plan

  variables {
    existing_vpc_id                  = null
    existing_edge_subnet_ids         = []
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    island_vpc_cidr                  = null
  }

  assert {
    condition = alltrue([
      contains(keys(aws_vpc_security_group_ingress_rule.rules), "cp_from_alb"),
      contains(keys(aws_vpc_security_group_ingress_rule.rules), "cp_from_dm"),
      !contains(keys(aws_vpc_security_group_ingress_rule.rules), "cp_from_tunnel"),
      aws_vpc_security_group_ingress_rule.rules["cp_from_dm"].description == "gatekeeper-ingress wake/handoff",
      aws_vpc_security_group_ingress_rule.rules["cp_from_alb"].referenced_security_group_id == "sg-alb0",
      aws_vpc_security_group_ingress_rule.rules["cp_from_dm"].referenced_security_group_id == "sg-gatekeeper_ingress0",
    ])
    error_message = "with the public ALB, API ingress stays on the ALB and wake/handoff stays on gatekeeper-ingress"
  }
}

run "cloudflare_without_alb_has_one_control_plane_rule_from_ingress" {
  command = plan

  variables {
    existing_vpc_id                    = null
    existing_edge_subnet_ids           = []
    existing_service_subnet_ids        = []
    existing_service_route_table_ids   = []
    island_vpc_cidr                    = null
    enable_public_alb                  = false
    enable_cloudflare_tunnel           = true
    enable_waf                         = true
    cloudflare_tunnel_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
  }

  assert {
    condition = alltrue([
      contains(keys(aws_vpc_security_group_ingress_rule.rules), "cp_from_dm"),
      contains(keys(aws_vpc_security_group_ingress_rule.rules), "console_from_tunnel"),
      !contains(keys(aws_vpc_security_group_ingress_rule.rules), "cp_from_tunnel"),
      !contains(keys(aws_vpc_security_group_ingress_rule.rules), "cp_from_alb"),
      aws_vpc_security_group_ingress_rule.rules["cp_from_dm"].from_port == 8088,
      aws_vpc_security_group_ingress_rule.rules["cp_from_dm"].referenced_security_group_id == "sg-gatekeeper_ingress0",
      aws_vpc_security_group_ingress_rule.rules["cp_from_dm"].description == "API via Cloudflare tunnel sidecar; gatekeeper-ingress wake/handoff",
      aws_vpc_security_group_ingress_rule.rules["console_from_tunnel"].from_port == 3000,
      length(distinct([
        for r in aws_vpc_security_group_ingress_rule.rules :
        "${r.security_group_id}:${r.from_port}:${coalesce(r.referenced_security_group_id, r.cidr_ipv4)}"
      ])) == length(aws_vpc_security_group_ingress_rule.rules),
    ])
    error_message = "Cloudflare without the public ALB keeps one 8088 rule from gatekeeper-ingress and no duplicate ingress tuples"
  }
}
