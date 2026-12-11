# Requires Terraform >= 1.11 (override_during in override_data/override_resource blocks); CI pins setup-terraform to 1.12.x.
# Plan-only tests with mocked providers: no credentials, no network, no live AWS. Values are example values only.
# Run: terraform init -backend=false && terraform test (scripts/conformance.sh and CI do this).
mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = {
      names = ["us-example-1a", "us-example-1b", "us-example-1c"]
    }
  }
  # Every policy document renders as a valid, empty JSON object (the default mock string is not JSON).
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

# dual_homed and none keep exactly one service table and never plan a NAT gateway.
run "dual_homed_az2" {
  command = plan

  variables {
    egress_mode = "dual_homed"
    az_count    = 2
  }

  assert {
    condition     = length(aws_route_table.service_private) == 1 && length(aws_nat_gateway.egress) == 0 && length(aws_eip.nat) == 0
    error_message = "dual_homed plans one table and no NAT gateway or EIP"
  }
  assert {
    condition     = length(aws_route.service_default_dual_homed) == 1 && length(aws_route.service_default_nat) == 0
    error_message = "dual_homed has exactly the one ENI default route"
  }
  assert {
    condition     = length(aws_route_table_association.service) == 2
    error_message = "both service subnets associate with the single table"
  }
}

# dual_homed with az_count 3 plans, and the non-blocking check warning fires (a check failure surfaces as the expected
# failure here, which is how terraform test observes a check warning).
run "dual_homed_az3_check_warning" {
  command = plan

  variables {
    egress_mode = "dual_homed"
    az_count    = 3
  }

  expect_failures = [check.dual_homed_single_egress_host]

  assert {
    condition     = length(aws_route_table.service_private) == 1 && length(aws_nat_gateway.egress) == 0
    error_message = "dual_homed at az_count 3 still plans one table and no NAT gateway"
  }
  assert {
    condition     = length(aws_route_table_association.service) == 3
    error_message = "all 3 service subnets associate with the one table"
  }
}

run "none_az2" {
  command = plan

  variables {
    egress_mode           = "none"
    acknowledge_no_egress = true
    az_count              = 2
  }

  assert {
    condition     = length(aws_route_table.service_private) == 1 && length(aws_nat_gateway.egress) == 0 && length(aws_eip.nat) == 0
    error_message = "none plans one table and no NAT gateway or EIP"
  }
  assert {
    condition     = length(aws_route.service_default_nat) == 0 && length(aws_route.service_default_dual_homed) == 0
    error_message = "none has no default route of any kind"
  }
}
