# Island egress option B inputs (existing_egress_subnet_ids, existing_egress_route_table_ids). Plan-only, mocked providers, example values only.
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
  values = { vpc_id = "vpc-example", associations = [], routes = [] }
}
override_data {
  target = data.aws_route_table.existing_egress[1]
  values = { vpc_id = "vpc-example", associations = [], routes = [] }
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

# AC1: option B with the lists empty fails validation.
run "option_b_with_empty_lists_rejected" {
  command = plan

  variables {
    island_egress = "operator_nat"
  }

  expect_failures = [var.existing_egress_subnet_ids, var.existing_egress_route_table_ids]
}

# AC1: option B with the wrong number of entries fails validation.
run "option_b_with_wrong_length_rejected" {
  command = plan

  variables {
    island_egress                   = "operator_nat"
    existing_egress_subnet_ids      = ["subnet-0n1"]
    existing_egress_route_table_ids = ["rtb-0n1"]
  }

  expect_failures = [var.existing_egress_subnet_ids, var.existing_egress_route_table_ids]
}

# AC2: option A with egress ids set fails validation.
run "option_a_with_egress_ids_rejected" {
  command = plan

  variables {
    island_egress                   = "own_nat"
    existing_egress_subnet_ids      = ["subnet-0n1", "subnet-0n2"]
    existing_egress_route_table_ids = ["rtb-0n1", "rtb-0n2"]
  }

  expect_failures = [var.existing_egress_subnet_ids, var.existing_egress_route_table_ids]
}

# AC2: ids set with placement existing fails validation.
run "placement_existing_with_egress_ids_rejected" {
  command = plan

  variables {
    existing_vpc_service_placement   = "existing"
    existing_service_subnet_ids      = ["subnet-0s1", "subnet-0s2"]
    existing_service_route_table_ids = ["rtb-0s1", "rtb-0s2"]
    existing_egress_subnet_ids      = ["subnet-0n1", "subnet-0n2"]
    existing_egress_route_table_ids = ["rtb-0n1", "rtb-0n2"]
  }

  expect_failures = [var.existing_egress_subnet_ids, var.existing_egress_route_table_ids]
}

# AC3: option B with valid mocked ids plans, and the data lookups match az_count.
run "option_b_with_valid_ids_plans" {
  command = plan

  variables {
    island_egress                   = "operator_nat"
    existing_egress_subnet_ids      = ["subnet-0n1", "subnet-0n2"]
    existing_egress_route_table_ids = ["rtb-0n1", "rtb-0n2"]
  }

  assert {
    condition     = length(data.aws_subnet.existing_egress) == var.az_count && length(data.aws_route_table.existing_egress) == var.az_count
    error_message = "one egress subnet and one egress route table lookup per AZ"
  }
}

# Distinct AZs: two egress subnets in the same AZ fail the check.
run "option_b_with_same_az_rejected" {
  command = plan

  variables {
    island_egress                   = "operator_nat"
    existing_egress_subnet_ids      = ["subnet-0n1", "subnet-0n2"]
    existing_egress_route_table_ids = ["rtb-0n1", "rtb-0n2"]
  }

  override_data {
    target = data.aws_subnet.existing_egress[1]
    values = { availability_zone = "us-example-1a", cidr_block = "10.0.31.0/24", vpc_id = "vpc-example" }
  }

  expect_failures = [terraform_data.island_egress_az_check]
}

# Defaults: no egress lookups.
run "defaults_have_no_egress_lookups" {
  command = plan

  variables {
    existing_vpc_service_placement   = "existing"
    existing_service_subnet_ids      = ["subnet-0s1", "subnet-0s2"]
    existing_service_route_table_ids = ["rtb-0s1", "rtb-0s2"]
  }

  assert {
    condition     = length(data.aws_subnet.existing_egress) == 0 && length(data.aws_route_table.existing_egress) == 0
    error_message = "no egress lookups unless island operator_nat"
  }
}
