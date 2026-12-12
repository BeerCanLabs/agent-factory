# Plan-only tests with mocked providers: no credentials, no network. Values are example values only.
mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = {
      names = ["us-example-1a", "us-example-1b", "us-example-1c"]
    }
  }
  mock_data "aws_vpc" {
    defaults = { cidr_block = "10.0.0.0/16", enable_dns_support = true, enable_dns_hostnames = true }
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
}

run "unset_default_unchanged" {
  command = plan

  assert {
    condition     = var.existing_vpc_id == null && length(aws_subnet.service) == 2
    error_message = "with existing_vpc_id unset nothing changes"
  }
}

run "existing_vpc_id_plans_without_guard" {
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
    condition     = length(data.aws_vpc.existing) == 1
    error_message = "existing_vpc_id set reads the VPC and plans with no not-yet-supported guard"
  }
}

run "dual_homed_rejected" {
  command = plan

  variables {
    egress_mode     = "dual_homed"
    existing_vpc_id = "vpc-0example"
  }

  expect_failures = [var.existing_vpc_id]
}

run "none_rejected" {
  command = plan

  variables {
    egress_mode           = "none"
    acknowledge_no_egress = true
    existing_vpc_id       = "vpc-0example"
  }

  expect_failures = [var.existing_vpc_id]
}

run "island_cidr_not_slash16_rejected" {
  command = plan

  variables {
    island_vpc_cidr = "10.99.0.0/24"
  }

  expect_failures = [var.island_vpc_cidr]
}

run "edge_list_length_rejected" {
  command = plan

  variables {
    egress_mode                      = "nat"
    existing_vpc_id                  = "vpc-0example"
    existing_edge_subnet_ids         = ["subnet-0e1"]
    existing_service_subnet_ids      = ["subnet-0s1", "subnet-0s2"]
    existing_service_route_table_ids = ["rtb-0s1", "rtb-0s2"]
    island_vpc_cidr                  = "10.99.0.0/16"
  }

  expect_failures = [var.existing_edge_subnet_ids]
}

run "service_list_length_rejected" {
  command = plan

  variables {
    egress_mode                      = "nat"
    existing_vpc_id                  = "vpc-0example"
    existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
    existing_service_subnet_ids      = ["subnet-0s1", "subnet-0s2", "subnet-0s3"]
    existing_service_route_table_ids = ["rtb-0s1", "rtb-0s2"]
    island_vpc_cidr                  = "10.99.0.0/16"
  }

  expect_failures = [var.existing_service_subnet_ids]
}

run "route_table_list_length_rejected" {
  command = plan

  variables {
    egress_mode                      = "nat"
    existing_vpc_id                  = "vpc-0example"
    existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
    existing_service_subnet_ids      = ["subnet-0s1", "subnet-0s2"]
    existing_service_route_table_ids = ["rtb-0s1"]
    island_vpc_cidr                  = "10.99.0.0/16"
  }

  expect_failures = [var.existing_service_route_table_ids]
}
