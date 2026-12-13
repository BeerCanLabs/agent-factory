# S5: the edge subnets' AZs must equal local.azs (same set, same count). Plan-only, mocked providers, example values only.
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

  egress_mode                      = "nat"
  existing_vpc_id                  = "vpc-0example"
  existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
  island_vpc_cidr                  = "10.99.0.0/16"
  existing_vpc_service_placement   = "island"
  island_egress                    = "own_nat"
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

# AC2: edge subnets in distinct AZs matching local.azs plan cleanly with the check planned.
run "edge_azs_match" {
  command = plan

  override_data {
    target = data.aws_subnet.existing_edge[0]
    values = { availability_zone = "us-example-1a", cidr_block = "10.0.20.0/24" }
  }
  override_data {
    target = data.aws_subnet.existing_edge[1]
    values = { availability_zone = "us-example-1b", cidr_block = "10.0.21.0/24" }
  }

  assert {
    condition     = length(terraform_data.island_edge_az_check) == 1 && toset(data.aws_subnet.existing_edge[*].availability_zone) == toset(local.azs)
    error_message = "the check is planned and passes when the edge AZs equal local.azs"
  }
}

# AC1: edge subnet AZs that differ from local.azs fail.
run "edge_azs_differ" {
  command = plan

  override_data {
    target = data.aws_subnet.existing_edge[0]
    values = { availability_zone = "us-example-1a", cidr_block = "10.0.20.0/24" }
  }
  override_data {
    target = data.aws_subnet.existing_edge[1]
    values = { availability_zone = "us-example-1c", cidr_block = "10.0.21.0/24" }
  }

  expect_failures = [terraform_data.island_edge_az_check]
}

# AC3: two edge subnets in the same AZ fail.
run "edge_azs_duplicate" {
  command = plan

  override_data {
    target = data.aws_subnet.existing_edge[0]
    values = { availability_zone = "us-example-1a", cidr_block = "10.0.20.0/24" }
  }
  override_data {
    target = data.aws_subnet.existing_edge[1]
    values = { availability_zone = "us-example-1a", cidr_block = "10.0.21.0/24" }
  }

  # The existing distinct-AZ check also rejects this input; both guards must fire.
  expect_failures = [terraform_data.island_edge_az_check, terraform_data.existing_vpc_az_check]
}
