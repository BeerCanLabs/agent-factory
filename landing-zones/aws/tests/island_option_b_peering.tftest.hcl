# Island egress option B peering, return routes and egress route precondition. Plan-only, mocked providers, example values only.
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
  existing_vpc_id                  = "vpc-example"
  existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
  existing_service_subnet_ids      = []
  existing_service_route_table_ids = []
  island_vpc_cidr                  = "10.99.0.0/16"
  existing_vpc_service_placement   = "island"
  island_egress                    = "operator_nat"
  existing_egress_subnet_ids       = ["subnet-0n1", "subnet-0n2"]
  existing_egress_route_table_ids  = ["rtb-0n1", "rtb-0n2"]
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

# AC1: option B peering routes target only the egress subnet CIDRs, and the island has no default route.
run "option_b_peering_routes_target_egress_cidrs_only" {
  command = plan

  assert {
    condition     = toset([for r in aws_route_table.agents.route : r.cidr_block]) == toset(["10.0.30.0/24", "10.0.31.0/24"]) && length(aws_route_table.agents.route) == 2
    error_message = "the island agents table routes exactly the egress subnet CIDRs"
  }
  assert {
    condition     = alltrue([for r in aws_route_table.agents.route : r.vpc_peering_connection_id == "pcx-example0" && r.gateway_id == null && r.nat_gateway_id == null])
    error_message = "every island route goes through the peering, never an IGW or NAT target"
  }
  assert {
    condition     = !contains(concat([for r in aws_route_table.agents.route : r.cidr_block], [for r in aws_route_table.island_service[0].route : r.cidr_block], [for r in aws_route_table.island_front_door[0].route : r.cidr_block]), "0.0.0.0/0")
    error_message = "no island table has a default route"
  }
}

# Return routes: one per operator egress route table, back to the island CIDR via the peering.
run "option_b_return_routes_on_egress_tables" {
  command = plan

  assert {
    condition     = toset(keys(aws_route.island_egress_return)) == toset(["rtb-0n1", "rtb-0n2"]) && alltrue([for r in values(aws_route.island_egress_return) : r.destination_cidr_block == "10.99.0.0/16" && r.vpc_peering_connection_id == "pcx-example0"])
    error_message = "each egress route table gets a return route to the island CIDR via the peering"
  }
  assert {
    condition     = length(aws_route.service_to_island) == 0
    error_message = "no service return routes under island placement"
  }
  assert {
    condition     = length(terraform_data.island_egress_route_check) == 1
    error_message = "the egress route precondition resource exists under option B"
  }
}

# AC2: an egress table with an { cidr_block = "0.0.0.0/0", gateway_id = "igw-0example", nat_gateway_id = "", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" } default route fails the precondition.
run "egress_table_with_igw_default_route_fails" {
  command = plan

  override_data {
    target = data.aws_route_table.existing_egress[0]
    values = { vpc_id = "vpc-example", associations = [{ main = false, route_table_association_id = "a-n1", subnet_id = "subnet-0n1", gateway_id = "" }], routes = [{ cidr_block = "0.0.0.0/0", gateway_id = "igw-0example", nat_gateway_id = "", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }] }
  }

  expect_failures = [terraform_data.island_egress_route_check]
}

# AC2: the VPC main table as an egress table fails the precondition.
run "egress_table_main_fails" {
  command = plan

  override_data {
    target = data.aws_route_table.existing_egress[1]
    values = { vpc_id = "vpc-example", associations = [{ main = true, route_table_association_id = "a-n2", subnet_id = "", gateway_id = "" }], routes = [{ cidr_block = "0.0.0.0/0", gateway_id = "", nat_gateway_id = "nat-0example", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }] }
  }

  expect_failures = [terraform_data.island_egress_route_check]
}

# AC3: option A (own_nat) has no option B peering routes, return routes or egress precondition.
run "option_a_has_no_peering_routes" {
  command = plan

  variables {
    island_egress                   = "own_nat"
    existing_egress_subnet_ids      = []
    existing_egress_route_table_ids = []
  }

  assert {
    condition     = length(aws_route_table.agents.route) == 0 && length(aws_route.island_egress_return) == 0 && length(terraform_data.island_egress_route_check) == 0
    error_message = "option A plans no egress peering routes, return routes or egress precondition"
  }
}
