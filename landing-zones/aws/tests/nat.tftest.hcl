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

# nat mode builds one service route table, EIP, NAT gateway and default route per AZ. A plan leaves generated ids unknown,
# so the overrides below pin an id per instance; that lets each route be compared with the NAT and table in its own AZ.
override_resource {
  target = aws_nat_gateway.egress[0]
  override_during = plan
  values          = { id = "nat-0" }
}
override_resource {
  target = aws_nat_gateway.egress[1]
  override_during = plan
  values          = { id = "nat-1" }
}
override_resource {
  target = aws_nat_gateway.egress[2]
  override_during = plan
  values          = { id = "nat-2" }
}
override_resource {
  target = aws_route_table.service_private[0]
  override_during = plan
  values          = { id = "rtb-0" }
}
override_resource {
  target = aws_route_table.service_private[1]
  override_during = plan
  values          = { id = "rtb-1" }
}
override_resource {
  target = aws_route_table.service_private[2]
  override_during = plan
  values          = { id = "rtb-2" }
}
override_resource {
  target = aws_eip.nat[0]
  override_during = plan
  values          = { id = "eipalloc-0" }
}
override_resource {
  target = aws_eip.nat[1]
  override_during = plan
  values          = { id = "eipalloc-1" }
}
override_resource {
  target = aws_eip.nat[2]
  override_during = plan
  values          = { id = "eipalloc-2" }
}
override_resource {
  target = aws_subnet.edge[0]
  override_during = plan
  values          = { id = "subnet-edge-0" }
}
override_resource {
  target = aws_subnet.edge[1]
  override_during = plan
  values          = { id = "subnet-edge-1" }
}
override_resource {
  target = aws_subnet.edge[2]
  override_during = plan
  values          = { id = "subnet-edge-2" }
}
override_resource {
  target = aws_subnet.service[0]
  override_during = plan
  values          = { id = "subnet-svc-0" }
}
override_resource {
  target = aws_subnet.service[1]
  override_during = plan
  values          = { id = "subnet-svc-1" }
}
override_resource {
  target = aws_subnet.service[2]
  override_during = plan
  values          = { id = "subnet-svc-2" }
}

run "nat_az2" {
  command = plan

  variables {
    egress_mode = "nat"
    az_count    = 2
  }

  assert {
    condition     = length(aws_route_table.service_private) == 2 && length(aws_nat_gateway.egress) == 2 && length(aws_eip.nat) == 2
    error_message = "nat at az_count 2 plans 2 tables, 2 NAT gateways and 2 EIPs"
  }
  assert {
    condition     = length(aws_route.service_default_nat) == 2 && length(aws_route.service_default_dual_homed) == 0
    error_message = "nat at az_count 2 plans 2 NAT default routes and no ENI route"
  }
  assert {
    condition     = alltrue([for i in range(2) : aws_route.service_default_nat[i].nat_gateway_id == aws_nat_gateway.egress[i].id && aws_route.service_default_nat[i].route_table_id == aws_route_table.service_private[i].id])
    error_message = "each table's default route must target the NAT gateway with the same index"
  }
  assert {
    condition     = alltrue([for i in range(2) : aws_nat_gateway.egress[i].subnet_id == aws_subnet.edge[i].id && aws_nat_gateway.egress[i].allocation_id == aws_eip.nat[i].id])
    error_message = "NAT i lives in edge subnet i (its own AZ) with EIP i"
  }
  assert {
    condition     = alltrue([for i in range(2) : aws_route_table_association.service[i].route_table_id == aws_route_table.service_private[i].id && aws_route_table_association.service[i].subnet_id == aws_subnet.service[i].id])
    error_message = "service subnet i associates with service table i"
  }
  assert {
    condition     = toset(aws_vpc_endpoint.s3_services[0].route_table_ids) == toset(aws_route_table.service_private[*].id) && length(aws_vpc_endpoint.s3_services[0].route_table_ids) == 2
    error_message = "the S3 endpoint covers all 2 service tables"
  }
  assert {
    condition     = toset(aws_vpc_endpoint.dynamodb[0].route_table_ids) == toset(aws_route_table.service_private[*].id) && length(aws_vpc_endpoint.dynamodb[0].route_table_ids) == 2
    error_message = "the DynamoDB endpoint covers all 2 service tables"
  }
  assert {
    condition     = length(aws_route_table_association.agents) == 2 && length(aws_route_table.agents.route) == 0
    error_message = "agents tier: association per AZ, table without a default route"
  }
}

run "nat_az3" {
  command = plan

  variables {
    egress_mode = "nat"
    az_count    = 3
  }

  assert {
    condition     = length(aws_route_table.service_private) == 3 && length(aws_nat_gateway.egress) == 3 && length(aws_eip.nat) == 3
    error_message = "nat at az_count 3 plans 3 tables, 3 NAT gateways and 3 EIPs"
  }
  assert {
    condition     = alltrue([for i in range(3) : aws_route.service_default_nat[i].nat_gateway_id == aws_nat_gateway.egress[i].id && aws_route.service_default_nat[i].route_table_id == aws_route_table.service_private[i].id])
    error_message = "each table's default route must target the NAT gateway with the same index"
  }
  assert {
    condition     = alltrue([for i in range(3) : aws_nat_gateway.egress[i].subnet_id == aws_subnet.edge[i].id])
    error_message = "NAT i lives in edge subnet i"
  }
  assert {
    condition     = toset(aws_vpc_endpoint.s3_services[0].route_table_ids) == toset(aws_route_table.service_private[*].id) && length(aws_vpc_endpoint.s3_services[0].route_table_ids) == 3
    error_message = "the S3 endpoint covers all 3 service tables"
  }
  assert {
    condition     = toset(aws_vpc_endpoint.dynamodb[0].route_table_ids) == toset(aws_route_table.service_private[*].id) && length(aws_vpc_endpoint.dynamodb[0].route_table_ids) == 3
    error_message = "the DynamoDB endpoint covers all 3 service tables"
  }
  assert {
    condition     = length(aws_route_table_association.agents) == 3 && length(aws_route_table.agents.route) == 0
    error_message = "agents tier: association per AZ, table without a default route"
  }
}
