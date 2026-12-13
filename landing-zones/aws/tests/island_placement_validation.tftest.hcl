# Island placement inputs (existing_vpc_service_placement, island_egress). Plan-only, mocked providers, example values only.
mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = {
      names = ["us-example-1a", "us-example-1b", "us-example-1c"]
    }
  }
  mock_data "aws_vpc" {
    defaults = { cidr_block = "10.0.0.0/16", enable_dns_support = true, enable_dns_hostnames = true }
  }
  mock_data "aws_subnet" {
    defaults = { availability_zone = "us-example-1a", cidr_block = "10.0.0.0/24" }
  }
  mock_data "aws_route_table" {
    defaults = {
      associations = []
      routes       = [{ cidr_block = "0.0.0.0/0", gateway_id = "", nat_gateway_id = "nat-0example" }]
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

# Existing-VPC reads: two subnets per tier in distinct AZs, so only the validation under test fails.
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

# AC4: default inputs plan exactly today's resources.
run "defaults_unchanged" {
  command = plan

  assert {
    condition     = var.existing_vpc_service_placement == "existing" && var.island_egress == null
    error_message = "placement defaults to existing and island_egress to null"
  }
  assert {
    condition     = length(aws_subnet.service) == 2 && length(aws_route_table_association.service) == 2 && length(aws_route_table.service_private) == 1
    error_message = "default service subnet, association and route table counts are the baseline"
  }
  assert {
    condition     = length(aws_vpc.island) == 0 && length(aws_vpc_peering_connection.island) == 0 && length(aws_nat_gateway.egress) == 0
    error_message = "defaults plan no island, peering or NAT gateway"
  }
}

# AC1: island placement with island_egress unset fails.
run "island_without_island_egress_rejected" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    egress_mode                      = "nat"
    existing_vpc_id                  = "vpc-0example"
    existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    island_vpc_cidr                  = "10.99.0.0/16"
  }

  expect_failures = [var.island_egress]
}

run "island_egress_unknown_value_rejected" {
  command = plan

  variables {
    island_egress = "tgw"
  }

  expect_failures = [var.island_egress]
}

run "island_egress_empty_string_rejected" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = ""
    egress_mode                      = "nat"
    existing_vpc_id                  = "vpc-0example"
    existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    island_vpc_cidr                  = "10.99.0.0/16"
  }

  expect_failures = [var.island_egress]
}

# AC2: island placement without existing_vpc_id fails.
run "island_without_existing_vpc_rejected" {
  command = plan

  variables {
    existing_vpc_service_placement = "island"
    island_egress                  = "own_nat"
    egress_mode                    = "nat"
    island_vpc_cidr                = "10.99.0.0/16"
  }

  expect_failures = [var.existing_vpc_service_placement]
}

# AC3: island placement with ingress_mode other than cidrs fails.
run "island_with_cloudflare_ingress_rejected" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    ingress_mode                     = "cloudflare"
    egress_mode                      = "nat"
    existing_vpc_id                  = "vpc-0example"
    existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    island_vpc_cidr                  = "10.99.0.0/16"
  }

  expect_failures = [var.existing_vpc_service_placement]
}

run "island_with_open_ingress_rejected" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "operator_nat"
    ingress_mode                     = "open"
    ingress_cidrs                    = []
    egress_mode                      = "nat"
    existing_vpc_id                  = "vpc-0example"
    existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    island_vpc_cidr                  = "10.99.0.0/16"
  }

  expect_failures = [var.existing_vpc_service_placement]
}

# AC3: island placement with island_vpc_cidr unset fails.
run "island_without_island_vpc_cidr_rejected" {
  command = plan

  # Everything else is valid; only island_vpc_cidr is omitted. The existing service route table list is empty on purpose:
  # in island placement the service-tier length rules are skipped (the operator's service tier is not used), so the
  # empty list no longer trips a rule of its own and only the island_vpc_cidr rule is expected to fail.
  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    egress_mode                      = "nat"
    existing_vpc_id                  = "vpc-0example"
    existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
  }

  expect_failures = [var.existing_vpc_service_placement]
}

# Island placement requires egress_mode = nat. existing_vpc_id is left unset: with it set, its own egress_mode = nat rule
# fails first and Terraform skips the placement validations that depend on it, so that rule could not be asserted.
run "island_with_dual_homed_rejected" {
  command = plan

  variables {
    existing_vpc_service_placement = "island"
    island_egress                  = "own_nat"
    island_vpc_cidr                = "10.99.0.0/16"
  }

  expect_failures = [var.existing_vpc_service_placement]
}

run "unknown_placement_rejected" {
  command = plan

  variables {
    existing_vpc_service_placement = "elsewhere"
  }

  expect_failures = [var.existing_vpc_service_placement]
}

# S4 send-back R1-4: island placement rejects non-empty existing_service_* lists instead of silently ignoring them.
run "island_with_service_subnet_ids_rejected" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    egress_mode                      = "nat"
    existing_vpc_id                  = "vpc-0example"
    existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
    existing_service_subnet_ids      = ["subnet-0s1", "subnet-0s2"]
    existing_service_route_table_ids = []
    island_vpc_cidr                  = "10.99.0.0/16"
  }

  expect_failures = [var.existing_service_subnet_ids]
}

run "island_with_service_route_table_ids_rejected" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    egress_mode                      = "nat"
    existing_vpc_id                  = "vpc-0example"
    existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = ["rtb-0s1", "rtb-0s2"]
    island_vpc_cidr                  = "10.99.0.0/16"
  }

  expect_failures = [var.existing_service_route_table_ids]
}
