# S24: option B gatekeeper-egress in the operator VPC and egress subnets with CIDR-based 8081 rules. Plan-only, mocked providers, example values only.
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
  ui_hostname                      = "app.example.com"
  egress_mode                      = "nat"
  existing_vpc_id                  = "vpc-example"
  existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
  existing_service_subnet_ids      = []
  existing_service_route_table_ids = []
  island_vpc_cidr                  = "10.99.0.0/16"
  existing_vpc_service_placement   = "island"
  island_egress                    = "operator_nat"
  existing_egress_subnet_ids       = ["subnet-0n1", "subnet-0n2"]
  existing_egress_route_table_ids  = ["rtb-0n1", "rtb-0n2"]
  control_plane_image              = "example.internal/control-plane:test"
  gatekeeper_ingress_image         = "example.internal/gatekeeper-ingress:test"
  gatekeeper_egress_image          = "example.internal/gatekeeper-egress:test"
}

override_data {
  target = data.aws_vpc.existing[0]
  values = {
    cidr_block              = "10.0.0.0/16"
    cidr_block_associations = []
    enable_dns_support      = true
    enable_dns_hostnames    = true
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
override_data {
  target = data.aws_subnet.existing_egress[0]
  values = { availability_zone = "us-example-1a", cidr_block = "10.0.30.0/24", vpc_id = "vpc-example" }
}
override_data {
  target = data.aws_subnet.existing_egress[1]
  values = { availability_zone = "us-example-1b", cidr_block = "10.0.31.0/24", vpc_id = "vpc-example" }
}
override_data {
  target = data.aws_route_table.existing_egress[0]
  values = { vpc_id = "vpc-example", associations = [{ main = false, route_table_association_id = "a-n1", subnet_id = "subnet-0n1", gateway_id = "" }], routes = [{ cidr_block = "0.0.0.0/0", gateway_id = "", nat_gateway_id = "nat-0example", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }] }
}
override_data {
  target = data.aws_route_table.existing_egress[1]
  values = { vpc_id = "vpc-example", associations = [{ main = false, route_table_association_id = "a-n2", subnet_id = "subnet-0n2", gateway_id = "" }], routes = [{ cidr_block = "0.0.0.0/0", gateway_id = "", nat_gateway_id = "nat-0example", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }] }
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

# AC a: the gatekeeper-egress SG is in the operator VPC and the service runs in the egress subnets.
run "option_b_gatekeeper_egress_in_operator_vpc_and_egress_subnets" {
  command = plan

  assert {
    condition     = aws_security_group.gatekeeper_egress.vpc_id == "vpc-example"
    error_message = "the gatekeeper-egress security group is in the operator VPC"
  }
  assert {
    condition     = aws_security_group.control_plane.vpc_id == "vpc-island0" && aws_security_group.gatekeeper_ingress.vpc_id == "vpc-island0"
    error_message = "the other service security groups stay in the island VPC"
  }
  assert {
    condition     = toset(one(aws_ecs_service.gatekeeper_egress[0].network_configuration).subnets) == toset(["subnet-0n1", "subnet-0n2"])
    error_message = "the gatekeeper-egress service uses the existing egress subnets"
  }
}

# AC a: 8081 ingress is CIDR-based, from the island agent and service subnets only.
run "option_b_8081_ingress_is_cidr_based_island_only" {
  command = plan

  assert {
    condition     = !contains(keys(aws_vpc_security_group_ingress_rule.rules), "gw_from_ag") && !contains(keys(aws_vpc_security_group_ingress_rule.rules), "gw_from_cp")
    error_message = "the security-group-reference 8081 rules are not created under option B"
  }
  assert {
    condition     = alltrue([for r in values(aws_vpc_security_group_ingress_rule.gatekeeper_egress_cidr) : r.from_port == 8081 && r.to_port == 8081 && r.ip_protocol == "tcp" && r.referenced_security_group_id == null && r.cidr_ipv4 != null])
    error_message = "every 8081 rule is a tcp CIDR rule"
  }
  assert {
    condition     = toset([for r in values(aws_vpc_security_group_ingress_rule.gatekeeper_egress_cidr) : r.cidr_ipv4]) == toset(concat(local.agents_subnet_cidrs, local.island_service_subnet_cidrs))
    error_message = "the sources are exactly the island agent and island service subnet CIDRs"
  }
  assert {
    condition     = alltrue([for r in values(aws_vpc_security_group_ingress_rule.gatekeeper_egress_cidr) : startswith(r.cidr_ipv4, "10.99.") && r.cidr_ipv4 != "0.0.0.0/0"])
    error_message = "no source is outside the island VPC"
  }
}

# AC b: island-side egress goes to the egress subnet CIDRs; the agents SG gains no egress CIDR.
run "option_b_island_side_egress_to_egress_subnet_cidrs" {
  command = plan

  assert {
    condition     = toset([for r in values(aws_vpc_security_group_egress_rule.control_plane_to_gatekeeper_egress) : r.cidr_ipv4]) == toset(["10.0.30.0/24", "10.0.31.0/24"]) && length(aws_vpc_security_group_egress_rule.control_plane_to_gatekeeper_egress) == 2
    error_message = "the control plane reaches exactly the egress subnet CIDRs"
  }
  assert {
    condition     = alltrue([for r in values(aws_vpc_security_group_egress_rule.control_plane_to_gatekeeper_egress) : r.from_port == 8081 && r.to_port == 8081 && r.ip_protocol == "tcp"])
    error_message = "the island-side egress rules are tcp 8081 only"
  }
  assert {
    condition     = length(setintersection(toset(flatten([for e in aws_security_group.agents.egress : e.cidr_blocks == null ? [] : e.cidr_blocks])), toset(["10.0.30.0/24", "10.0.31.0/24", "0.0.0.0/0"]))) == 0
    error_message = "the agents security group has no egress CIDR to the egress subnets or the internet"
  }
}

# 8088 from gatekeeper-egress into the control plane is CIDR-based under option B (no cross-VPC group reference).
run "option_b_control_plane_8088_from_egress_subnet_cidrs" {
  command = plan

  assert {
    condition     = !contains(keys(aws_vpc_security_group_ingress_rule.rules), "cp_from_gw")
    error_message = "the group-reference cp_from_gw rule is not created under option B"
  }
  assert {
    condition     = toset([for r in values(aws_vpc_security_group_ingress_rule.control_plane_from_gatekeeper_egress) : r.cidr_ipv4]) == toset(["10.0.30.0/24", "10.0.31.0/24"]) && alltrue([for r in values(aws_vpc_security_group_ingress_rule.control_plane_from_gatekeeper_egress) : r.from_port == 8088 && r.referenced_security_group_id == null])
    error_message = "8088 into the control plane comes from the egress subnet CIDRs only"
  }
}

# §6.20 AS6 (GAP-540): add-ons are in the island and the gatekeeper-egress is not, so its egress subnets are named by CIDR.
run "option_b_addons_from_egress_subnet_cidrs" {
  command = plan

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.addons_from_gatekeeper_egress) == 0 && toset([for r in values(aws_vpc_security_group_ingress_rule.addons_from_gatekeeper_egress_cidr) : r.cidr_ipv4]) == toset(["10.0.30.0/24", "10.0.31.0/24"])
    error_message = "agent calls reach add-ons from the egress subnet CIDRs only"
  }
}

run "option_b_island_service_table_routes_to_egress_subnets_over_the_peering" {
  command = plan

  assert {
    condition     = toset([for r in aws_route_table.island_service[0].route : r.cidr_block]) == toset(["10.0.30.0/24", "10.0.31.0/24"]) && alltrue([for r in aws_route_table.island_service[0].route : r.vpc_peering_connection_id != null && r.gateway_id == null && r.nat_gateway_id == null])
    error_message = "S25: under option B the island service table routes only to the egress subnet CIDRs, over the peering (so the control plane reaches gatekeeper-egress)"
  }
  assert {
    condition     = !contains([for r in aws_route_table.island_service[0].route : r.cidr_block], "0.0.0.0/0") && length(aws_route_table.island_front_door[0].route) == 0
    error_message = "S25: no default route on the service table and no routes on the front-door table"
  }
}
