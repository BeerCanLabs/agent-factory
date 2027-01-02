# S4: existing_service_* inputs are read only under placement existing; locals route each tier by placement.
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

# AC1: island placement plans with both existing_service lists empty, and reads none of them.
run "island_with_empty_service_lists" {
  command = plan

  variables {
    egress_mode                      = "nat"
    existing_vpc_id                  = "vpc-0example"
    existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    island_vpc_cidr                  = "10.99.0.0/16"
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
  }

  assert {
    condition     = length(data.aws_subnet.existing_service) == 0 && length(data.aws_route_table.existing_service) == 0
    error_message = "island placement reads no existing service subnets or route tables"
  }
  assert {
    condition     = length(terraform_data.existing_vpc_route_check) == 0 && length(aws_route.service_to_island) == 0
    error_message = "island placement runs no service route check and edits no operator route tables"
  }
  assert {
    condition     = local.service_vpc_id == "vpc-island0" && local.agents_vpc_id == "vpc-island0" && local.edge_vpc_id == "vpc-0example"
    error_message = "island placement: service and agents in the island VPC, edge in the existing VPC"
  }
  assert {
    condition     = length(local.service_subnet_ids) == var.az_count && length(local.egress_subnet_ids) == 0
    error_message = "island placement: one service subnet id per AZ, no operator egress subnets for own_nat"
  }
  assert {
    condition     = local.service_vpc_cidr == "10.99.0.0/16"
    error_message = "island placement: service tier CIDR is the island VPC CIDR, not the existing VPC's"
  }
  assert {
    condition     = length(local.service_vpc_cidrs) == 1 && local.service_vpc_cidrs[0] == "10.99.0.0/16"
    error_message = "island placement: service tier CIDR list is the island VPC CIDR only"
  }
  assert {
    condition     = aws_lb_target_group.control[0].vpc_id == "vpc-island0"
    error_message = "island placement: the control target group sits in the island VPC with its targets"
  }
  assert {
    condition     = aws_service_discovery_private_dns_namespace.factory.vpc == "vpc-island0" && length(aws_route53_zone_association.island) == 0
    error_message = "island placement: the namespace zone lives in the island VPC and no zone association exists (S14)"
  }
}

# AC2: placement existing keeps the baseline reads and resources.
run "existing_placement_baseline" {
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
    condition     = length(data.aws_subnet.existing_service) == 2 && length(data.aws_route_table.existing_service) == 2
    error_message = "placement existing reads each listed service subnet and route table"
  }
  assert {
    condition     = length(terraform_data.existing_vpc_route_check) == 1 && length(aws_route.service_to_island) == 2 && length(aws_vpc.island) == 1
    error_message = "placement existing keeps the route check, the return routes and the island VPC"
  }
  assert {
    condition     = local.service_vpc_id == "vpc-0example" && join(",", local.service_subnet_ids) == "subnet-0s1,subnet-0s2" && length(local.agents_peering_routes) == 2 && length(local.egress_subnet_ids) == 0
    error_message = "placement existing: service tier is the operator's VPC and subnets"
  }
  assert {
    condition     = aws_lb_target_group.control[0].vpc_id == "vpc-0example" && aws_service_discovery_private_dns_namespace.factory.vpc == "vpc-0example"
    error_message = "placement existing: target groups and the namespace stay in the operator's VPC"
  }
}

# AC3: default mode plans the baseline counts.
run "default_mode_baseline" {
  command = plan

  assert {
    condition     = length(aws_subnet.service) == 2 && length(aws_subnet.edge) == 2 && length(aws_route_table.service_private) == 1 && length(aws_vpc.island) == 0
    error_message = "default mode counts are the baseline"
  }
  assert {
    condition     = length(data.aws_subnet.existing_service) == 0 && length(data.aws_route_table.existing_service) == 0 && length(aws_route.service_to_island) == 0 && length(terraform_data.existing_vpc_route_check) == 0
    error_message = "default mode reads nothing from an existing VPC"
  }
  assert {
    condition     = local.service_vpc_id == "vpc-factory0" && length(local.agents_peering_routes) == 0
    error_message = "default mode: service tier is the factory VPC"
  }
  assert {
    condition     = aws_lb_target_group.control[0].vpc_id == "vpc-factory0" && aws_service_discovery_private_dns_namespace.factory.vpc == "vpc-factory0"
    error_message = "default mode: target groups and the namespace stay in the factory VPC"
  }
}
