# S6: island front-door, service and agent subnet tiers, and route tables with no default route.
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

# AC1 and AC2: island placement, two AZs. Each tier has az_count subnets and none of the tier tables routes anywhere.
run "island_tiers_two_azs" {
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
    condition     = length(aws_subnet.island_front_door) == 2 && length(aws_subnet.island_service) == 2 && length(aws_subnet.agents) == 2
    error_message = "each island tier has az_count subnets"
  }
  assert {
    condition     = length(aws_route_table.island_front_door) == 1 && length(aws_route_table.island_service) == 1 && length(aws_route_table_association.island_front_door) == 2 && length(aws_route_table_association.island_service) == 2
    error_message = "one table per island tier, associated with each AZ's subnet"
  }
  assert {
    condition     = length(aws_route_table.island_front_door[0].route) == 0 && length(aws_route_table.island_service[0].route) == 0 && length(aws_route_table.agents.route) == 0
    error_message = "no front-door, service or agent route table has any route (so no 0.0.0.0/0)"
  }
  assert {
    condition     = length(aws_route_table_association.agents) == 2 && length(local.island_front_door_subnet_ids) == 2 && length(local.island_service_subnet_ids) == 2
    error_message = "island handles and agent associations are per AZ"
  }
}

# AC2 at three AZs.
run "island_tiers_three_azs" {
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
    condition     = length(aws_subnet.island_front_door) == 3 && length(aws_subnet.island_service) == 3 && length(aws_subnet.agents) == 3
    error_message = "each island tier has three subnets at az_count 3"
  }
}

# AC3: placement existing creates no island tier resources; counts equal the baseline.
run "existing_placement_no_island_tiers" {
  command = plan

  variables {
    egress_mode                      = "nat"
    existing_vpc_id                  = "vpc-0example"
    existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
    existing_service_subnet_ids      = ["subnet-0s1", "subnet-0s2"]
    existing_service_route_table_ids = ["rtb-0s1", "rtb-0s2"]
    island_vpc_cidr                  = "10.99.0.0/16"
  }

  assert {
    condition     = length(aws_subnet.island_front_door) == 0 && length(aws_subnet.island_service) == 0 && length(aws_route_table.island_front_door) == 0 && length(aws_route_table.island_service) == 0
    error_message = "placement existing creates no island tier subnets or tables"
  }
  assert {
    condition     = length(aws_subnet.agents) == 2 && length(aws_route_table.agents.route) == 2 && length(aws_vpc.island) == 1
    error_message = "placement existing keeps the baseline agents subnets, peering routes and island VPC"
  }
}

# AC3: default mode creates no island tier resources; counts equal the baseline.
run "default_mode_no_island_tiers" {
  command = plan

  assert {
    condition     = length(aws_subnet.island_front_door) == 0 && length(aws_subnet.island_service) == 0 && length(aws_route_table_association.island_front_door) == 0 && length(aws_route_table_association.island_service) == 0
    error_message = "default mode creates no island tier resources"
  }
  assert {
    condition     = length(aws_subnet.service) == 2 && length(aws_subnet.edge) == 2 && length(aws_subnet.agents) == 2 && length(aws_route_table.service_private) == 1
    error_message = "default mode counts are the baseline"
  }
}
