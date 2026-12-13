# S7: option A island egress: public egress subnets (IGW), egress-task subnets (NAT per AZ), no peering.
# Plan-only, mocked providers, example values only.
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
  ui_hostname     = "app.example.com"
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
  target = data.aws_subnet.existing_edge[0]
  values = { availability_zone = "us-example-1a", cidr_block = "10.0.20.0/24" }
}
override_data {
  target = data.aws_subnet.existing_edge[1]
  values = { availability_zone = "us-example-1b", cidr_block = "10.0.21.0/24" }
}
override_data {
  target = data.aws_subnet.existing_edge[2]
  values = { availability_zone = "us-example-1c", cidr_block = "10.0.22.0/24" }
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
  values = { availability_zone = "us-example-1a", cidr_block = "10.99.200.0/24" }
}
override_data {
  target = data.aws_subnet.existing_egress[1]
  values = { availability_zone = "us-example-1b", cidr_block = "10.99.201.0/24" }
}
override_data {
  target = data.aws_route_table.existing_service[0]
  values = { associations = [{ main = false, route_table_association_id = "a-1", subnet_id = "subnet-0s1", gateway_id = "" }], routes = [{ cidr_block = "0.0.0.0/0", gateway_id = "", nat_gateway_id = "nat-0example", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }] }
}
override_data {
  target = data.aws_route_table.existing_service[1]
  values = { associations = [{ main = false, route_table_association_id = "a-2", subnet_id = "subnet-0s2", gateway_id = "" }], routes = [{ cidr_block = "0.0.0.0/0", gateway_id = "", nat_gateway_id = "nat-0example", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }] }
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

# AC1 and AC2: option A. Only the public tier (IGW) and the egress-task tier (NAT) have default routes; no peering.
run "option_a_default_routes_and_no_peering" {
  command = plan

  variables {
    egress_mode                    = "nat"
    existing_vpc_id                = "vpc-0example"
    existing_edge_subnet_ids       = ["subnet-0e1", "subnet-0e2"]
    island_vpc_cidr                = "10.99.0.0/16"
    existing_vpc_service_placement = "island"
    island_egress                  = "own_nat"
  }

  assert {
    condition     = length(aws_subnet.island_public) == 2 && length(aws_subnet.island_egress_task) == 2 && length(aws_internet_gateway.island) == 1 && length(aws_eip.island_nat) == 2 && length(aws_nat_gateway.island_egress) == 2
    error_message = "option A has an IGW, and per AZ a public subnet, an egress-task subnet, an EIP and a NAT"
  }
  assert {
    condition     = length(local.island_public_subnet_ids) == 2 && length(local.island_egress_task_subnet_ids) == 2 && length(aws_route_table_association.island_public) == 2 && length(aws_route_table_association.island_egress_task) == 2
    error_message = "the tiers are exposed through the island tier handles and associated per AZ"
  }
  assert {
    condition     = length(aws_route_table.island_public[0].route) == 1 && length(aws_route_table.island_egress_task) == 2
    error_message = "the public table has exactly one inline route (the IGW default); there is one egress-task table per AZ"
  }
  assert {
    condition     = alltrue([for r in aws_route.island_egress_default : r.destination_cidr_block == "0.0.0.0/0"]) && length(aws_route.island_egress_default) == 2
    error_message = "each egress-task table has a separate default aws_route (to its NAT)"
  }
  assert {
    condition     = length(aws_route_table.island_front_door[0].route) == 0 && length(aws_route_table.island_service[0].route) == 0 && length(aws_route_table.agents.route) == 0
    error_message = "front-door, service and agent tables still have no route"
  }
  assert {
    condition     = length(aws_vpc_peering_connection.island) == 0 && length(aws_route.service_to_island) == 0
    error_message = "option A plans no peering connection"
  }
}

# AC1 at three AZs: NAT per AZ.
run "option_a_three_azs" {
  command = plan

  variables {
    az_count                       = 3
    egress_mode                    = "nat"
    existing_vpc_id                = "vpc-0example"
    existing_edge_subnet_ids       = ["subnet-0e1", "subnet-0e2", "subnet-0e3"]
    island_vpc_cidr                = "10.99.0.0/16"
    existing_vpc_service_placement = "island"
    island_egress                  = "own_nat"
  }

  assert {
    condition     = length(aws_nat_gateway.island_egress) == 3 && length(aws_route.island_egress_default) == 3 && length(aws_route_table.island_egress_task) == 3
    error_message = "one NAT, default route and egress-task table per AZ"
  }
}

# AC3: option B plans none of the option A resources.
run "option_b_has_no_option_a_resources" {
  command = plan

  variables {
    egress_mode                     = "nat"
    existing_vpc_id                 = "vpc-0example"
    existing_edge_subnet_ids        = ["subnet-0e1", "subnet-0e2"]
    island_vpc_cidr                 = "10.99.0.0/16"
    existing_vpc_service_placement  = "island"
    island_egress                   = "operator_nat"
    existing_egress_subnet_ids      = ["subnet-0n1", "subnet-0n2"]
    existing_egress_route_table_ids = ["rtb-0n1", "rtb-0n2"]
  }

  assert {
    condition     = length(aws_subnet.island_public) == 0 && length(aws_subnet.island_egress_task) == 0 && length(aws_internet_gateway.island) == 0 && length(aws_eip.island_nat) == 0 && length(aws_nat_gateway.island_egress) == 0
    error_message = "option B has no public or egress-task subnets, IGW, EIP or NAT"
  }
  assert {
    condition     = length(aws_route_table.island_public) == 0 && length(aws_route_table.island_egress_task) == 0 && length(aws_route.island_egress_default) == 0 && length(aws_vpc_peering_connection.island) == 1
    error_message = "option B has none of the option A tables or routes (its peering stays)"
  }
}

# AC3: default mode plans none of them either.
run "default_mode_has_no_option_a_resources" {
  command = plan

  assert {
    condition     = length(aws_subnet.island_public) == 0 && length(aws_internet_gateway.island) == 0 && length(aws_nat_gateway.island_egress) == 0 && length(aws_route.island_egress_default) == 0
    error_message = "default mode has no island egress tier"
  }
}
