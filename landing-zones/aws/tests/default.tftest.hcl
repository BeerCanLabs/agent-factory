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

# Defaults: az_count 2, dual_homed, one service table at index 0, no NAT (no plan diff structure at defaults).
run "defaults" {
  command = plan

  assert {
    condition     = var.az_count == 2 && length(local.azs) == 2
    error_message = "default az_count must be 2 with two AZs"
  }
  assert {
    condition     = length(aws_route_table.service_private) == 1
    error_message = "defaults must plan exactly one service route table"
  }
  assert {
    condition     = aws_route_table.service_private[0].tags["Name"] == "factory-prod-service-private"
    error_message = "the single table is index 0 and keeps the unchanged name"
  }
  assert {
    condition     = length(aws_nat_gateway.egress) == 0 && length(aws_eip.nat) == 0 && length(aws_route.service_default_nat) == 0
    error_message = "defaults plan no NAT gateway, EIP or NAT route"
  }
  assert {
    condition     = length(aws_route.service_default_dual_homed) == 1
    error_message = "dual_homed default plans the single ENI default route"
  }
  assert {
    condition     = length(aws_route_table_association.service) == 2 && length(aws_subnet.service) == 2
    error_message = "service associations equal az_count"
  }
}

# The agents tier: no default route on its table, one association per AZ (az_count 3 in nat mode, a clean plan).
run "agents_table_has_no_default_route_az3" {
  command = plan

  variables {
    az_count    = 3
    egress_mode = "nat"
  }

  assert {
    condition     = length(aws_route_table_association.agents) == 3
    error_message = "agents association count must equal az_count"
  }
  assert {
    condition     = length(aws_route_table.agents.route) == 0
    error_message = "the agents table must have no inline routes (no default route)"
  }
}
