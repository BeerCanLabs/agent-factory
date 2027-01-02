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

# The service subnet id is generated, so a plan leaves it unknown. Pin it so the dual_homed run can assert the egress
# service's subnet list is exactly service[0].
override_resource {
  target          = aws_subnet.service[0]
  override_during = plan
  values          = { id = "subnet-svc-0" }
}

# Defaults: az_count 2, dual_homed, one service table at index 0, no NAT (no plan diff structure at defaults).
run "defaults" {
  command = plan

  assert {
    condition     = var.az_count == 2 && length(local.azs) == 2
    error_message = "default az_count must be 2 with two AZs"
  }
  assert {
    condition     = var.island_vpc_cidr == null
    error_message = "default island_vpc_cidr stays null so a fresh install is not existing-VPC mode"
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

# Service counts: each count defaults to today's value, so the plan has no count diff. Images are set so the services plan.
run "service_counts_unchanged_at_defaults" {
  command = plan

  variables {
    control_plane_image      = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
    gatekeeper_ingress_image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
    gatekeeper_egress_image  = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
    console_image            = "123456789012.dkr.ecr.us-example-1.amazonaws.com/console:example"
  }

  assert {
    condition     = aws_ecs_service.console[0].desired_count == 1
    error_message = "console desired_count must default to 1"
  }
  assert {
    condition     = aws_ecs_service.gatekeeper_egress[0].desired_count == 1
    error_message = "gatekeeper-egress desired_count must default to 1"
  }
  assert {
    condition     = aws_ecs_service.gatekeeper_ingress[0].desired_count == 1
    error_message = "gatekeeper-ingress must stay pinned to 1"
  }
  assert {
    condition     = aws_ecs_service.control_plane[0].desired_count == 1
    error_message = "control plane must stay at 1"
  }
}

# dual_homed forces the egress service to 1 task even when the count is raised.
run "egress_count_forced_to_one_under_dual_homed" {
  command = plan

  variables {
    gatekeeper_egress_count  = 3
    control_plane_image      = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
    gatekeeper_ingress_image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
    gatekeeper_egress_image  = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
  }

  assert {
    condition     = aws_ecs_service.gatekeeper_egress[0].desired_count == 1
    error_message = "dual_homed must force the egress service to 1 task"
  }
  assert {
    condition     = length(aws_ecs_service.gatekeeper_egress[0].network_configuration[0].subnets) == 1
    error_message = "dual_homed must pin the egress service to a single subnet"
  }
  assert {
    condition     = toset(aws_ecs_service.gatekeeper_egress[0].network_configuration[0].subnets) == toset([aws_subnet.service[0].id])
    error_message = "dual_homed must pin the egress service to service[0] (the gatekeeper-egress host's subnet)"
  }
}

# nat mode keeps the requested count: with defaults it is 1 task.
run "nat_egress_count_defaults" {
  command = plan

  variables {
    egress_mode              = "nat"
    control_plane_image      = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
    gatekeeper_ingress_image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
    gatekeeper_egress_image  = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
  }

  assert {
    condition     = aws_ecs_service.gatekeeper_egress[0].desired_count == 1
    error_message = "nat with the default gatekeeper_egress_count must plan 1 egress task"
  }
}

# nat mode honors gatekeeper_egress_count: 3 plans 3 egress tasks.
run "nat_egress_count_three" {
  command = plan

  variables {
    egress_mode              = "nat"
    gatekeeper_egress_count  = 3
    control_plane_image      = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
    gatekeeper_ingress_image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
    gatekeeper_egress_image  = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
  }

  assert {
    condition     = aws_ecs_service.gatekeeper_egress[0].desired_count == 3
    error_message = "nat must plan gatekeeper_egress_count (3) egress tasks"
  }
}

# A count of 0 is rejected by validation.
run "console_count_zero_rejected" {
  command = plan

  variables {
    console_count = 0
  }

  expect_failures = [var.console_count]
}

run "gatekeeper_egress_count_zero_rejected" {
  command = plan

  variables {
    gatekeeper_egress_count = 0
  }

  expect_failures = [var.gatekeeper_egress_count]
}
