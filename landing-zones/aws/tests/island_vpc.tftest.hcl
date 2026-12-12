# Island VPC core (existing-VPC mode). Plan-only, mocked providers, example values only.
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

run "island_vpc_and_peering" {
  command = plan

  assert {
    condition     = length(aws_vpc.island) == 1 && aws_vpc.island[0].enable_dns_support && aws_vpc.island[0].enable_dns_hostnames && aws_vpc.island[0].cidr_block == "10.99.0.0/16"
    error_message = "one island VPC with DNS support and hostnames enabled"
  }
  assert {
    condition     = length(aws_vpc_peering_connection.island) == 1 && aws_vpc_peering_connection.island[0].auto_accept && aws_vpc_peering_connection.island[0].peer_vpc_id == "vpc-0example" && aws_vpc_peering_connection.island[0].vpc_id == "vpc-island0"
    error_message = "one auto-accepted peering from the island to the existing VPC"
  }
}

run "agent_routes_are_peering_only" {
  command = plan

  assert {
    condition     = length(aws_route_table.agents.route) == var.az_count
    error_message = "inline route count equals az_count"
  }
  assert {
    condition     = alltrue([for r in aws_route_table.agents.route : r.vpc_peering_connection_id == "pcx-example0"])
    error_message = "every inline route targets the peering"
  }
  assert {
    condition     = alltrue([for r in aws_route_table.agents.route : r.cidr_block != "0.0.0.0/0" && r.gateway_id == null && r.nat_gateway_id == null && r.transit_gateway_id == null])
    error_message = "no default route, and no IGW, NAT or TGW target"
  }
  assert {
    condition     = toset([for r in aws_route_table.agents.route : r.cidr_block]) == toset(["10.0.0.0/24", "10.0.1.0/24"])
    error_message = "one route per existing service subnet CIDR"
  }
}

run "agents_live_in_the_island" {
  command = plan

  assert {
    condition     = local.agents_vpc_id == "vpc-island0" && aws_subnet.agents[0].vpc_id == "vpc-island0" && aws_subnet.agents[1].vpc_id == "vpc-island0"
    error_message = "agents_vpc_id and the agent subnets are the island VPC"
  }
  assert {
    condition     = aws_subnet.agents[0].cidr_block == "10.99.10.0/24" && aws_subnet.agents[1].cidr_block == "10.99.11.0/24"
    error_message = "agent subnets are carved from the island CIDR at 10+i"
  }
  assert {
    condition     = aws_route_table.agents.vpc_id == "vpc-island0"
    error_message = "the agent route table is in the island"
  }
}

run "one_flow_log_on_the_island_only" {
  command = plan

  assert {
    condition     = length(aws_flow_log.vpc) == 1 && aws_flow_log.vpc[0].vpc_id == "vpc-island0"
    error_message = "exactly one flow log, on the island VPC"
  }
  assert {
    condition     = aws_flow_log.vpc[0].vpc_id != var.existing_vpc_id
    error_message = "no flow log targets the existing VPC"
  }
}

run "default_mode_unchanged" {
  command = plan

  variables {
    existing_vpc_id = null
  }

  assert {
    condition     = local.agents_vpc_id == "vpc-factory0" && length(aws_vpc.island) == 0 && length(aws_vpc_peering_connection.island) == 0
    error_message = "default mode: agents stay in the factory VPC, no island or peering"
  }
  assert {
    condition     = length(aws_route_table.agents.route) == 0
    error_message = "default mode: the agent route table keeps an empty authoritative route list"
  }
}
