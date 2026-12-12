# S6: factory network gating in existing-VPC mode. Plan-only, mocked providers, example values only.
# Mode runs set existing_vpc_preview = true (and existing_vpc_id) so the not-yet-supported guard is bypassed.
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

run "mode_skips_factory_network" {
  command = plan

  assert {
    condition = alltrue([
      length(aws_vpc.factory) == 0,
      length(aws_internet_gateway.factory) == 0,
      length(aws_subnet.edge) == 0,
      length(aws_subnet.service) == 0,
      length(aws_route_table.edge) == 0,
      length(aws_route_table.service_private) == 0,
      length(aws_route_table_association.edge) == 0,
      length(aws_route_table_association.service) == 0,
    ])
    error_message = "no factory VPC, IGW, edge or service subnet, route table or association in the mode"
  }
  assert {
    condition     = length(aws_vpc_endpoint.s3_services) == 0 && length(aws_vpc_endpoint.dynamodb) == 0
    error_message = "no service-tier endpoints in the mode"
  }
  assert {
    condition     = length(aws_route.service_default_nat) == 0 && length(aws_route.service_default_dual_homed) == 0
    error_message = "no service default routes are planned in the mode (the existing tables own theirs)"
  }
}

run "mode_service_and_edge_locals_use_existing_ids" {
  command = plan

  assert {
    condition = alltrue([
      local.edge_vpc_id == "vpc-0example",
      local.service_vpc_id == "vpc-0example",
      local.edge_subnet_ids == tolist(["subnet-0e1", "subnet-0e2"]),
      local.service_subnet_ids == tolist(["subnet-0s1", "subnet-0s2"]),
      local.edge_vpc_cidr == "10.0.0.0/16",
      local.service_vpc_cidr == "10.0.0.0/16",
      local.service_subnet_cidrs[0] == "10.0.0.0/24",
      local.edge_subnet_cidrs[0] == "10.0.20.0/24",
    ])
    error_message = "edge and service tier locals must resolve to the existing VPC and subnets"
  }
  assert {
    condition     = aws_security_group.control_plane.vpc_id == "vpc-0example" && aws_security_group.alb.vpc_id == "vpc-0example" && aws_lb.factory.subnets == toset(["subnet-0e1", "subnet-0e2"])
    error_message = "service and edge consumers must use the existing VPC and subnets"
  }
}

run "mode_agents_do_not_touch_factory_vpc" {
  command = plan

  assert {
    condition     = local.agents_vpc_id == "vpc-island0" && aws_security_group.agents.vpc_id == "vpc-island0" && aws_subnet.agents[0].vpc_id == "vpc-island0"
    error_message = "agent tier stays on the island and never references the factory VPC"
  }
}
