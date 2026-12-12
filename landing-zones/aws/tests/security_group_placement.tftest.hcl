# Security group placement (existing-VPC mode and default). Plan-only, mocked providers, example values only.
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
  existing_vpc_preview             = true
  existing_vpc_id                  = "vpc-0example"
  existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
  existing_service_subnet_ids      = ["subnet-0s1", "subnet-0s2"]
  existing_service_route_table_ids = ["rtb-0s1", "rtb-0s2"]
  island_vpc_cidr                  = "10.99.0.0/16"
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

run "mode_agents_and_endpoints_sgs_in_island" {
  command = plan

  assert {
    condition     = aws_security_group.agents.vpc_id == "vpc-island0" && aws_security_group.endpoints.vpc_id == "vpc-island0"
    error_message = "agents and endpoints SGs are in the island VPC"
  }
}

run "mode_other_sgs_stay_in_existing_vpc" {
  command = plan

  assert {
    condition = alltrue([for sg in [
      aws_security_group.alb,
      aws_security_group.control_plane,
      aws_security_group.gatekeeper_egress,
      aws_security_group.gatekeeper_ingress,
      aws_security_group.efs,
    ] : sg.vpc_id == "vpc-0example"])
    error_message = "alb, control_plane, gatekeeper_* and efs SGs stay in the existing VPC"
  }
  assert {
    condition     = aws_security_group.agents.vpc_id != var.existing_vpc_id && aws_security_group.endpoints.vpc_id != var.existing_vpc_id && aws_security_group.alb.vpc_id != "vpc-island0" && aws_security_group.control_plane.vpc_id != "vpc-island0"
    error_message = "the two groups are split: agents and endpoints are not in the existing VPC, alb and control_plane are not in the island"
  }
}

run "default_all_sgs_in_factory_vpc" {
  command = plan

  variables {
    existing_vpc_preview = false
    existing_vpc_id      = null

    existing_edge_subnet_ids         = []
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    island_vpc_cidr                  = null
  }

  assert {
    condition = alltrue([for sg in [
      aws_security_group.alb,
      aws_security_group.control_plane,
      aws_security_group.gatekeeper_egress,
      aws_security_group.gatekeeper_ingress,
      aws_security_group.agents,
      aws_security_group.endpoints,
      aws_security_group.efs,
    ] : sg.vpc_id == "vpc-factory0"])
    error_message = "default mode keeps every SG in the factory VPC"
  }
  assert {
    condition     = local.agents_vpc_id == aws_vpc.factory[0].id && local.agents_vpc_cidr == var.vpc_cidr
    error_message = "default-mode agents resolve to the factory VPC and CIDR"
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.rules["ep_from_vpc"].cidr_ipv4 == var.vpc_cidr && aws_vpc_security_group_ingress_rule.rules["ep_from_vpc"].from_port == 443
    error_message = "default-mode endpoints ingress rule is the 443 rule from the factory VPC CIDR"
  }
}
