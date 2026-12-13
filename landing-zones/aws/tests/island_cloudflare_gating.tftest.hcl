# Cloudflare gating by placement (S10). Plan-only, mocked providers, example values only.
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
  existing_vpc_id                  = "vpc-0example"
  existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
  existing_service_subnet_ids      = ["subnet-0s1", "subnet-0s2"]
  existing_service_route_table_ids = ["rtb-0s1", "rtb-0s2"]
  island_vpc_cidr                  = "10.99.0.0/16"
  cloudflare_zone_id               = "0123456789abcdef0123456789abcdef"
  cloudflare_account_id            = "fedcba9876543210fedcba9876543210"
  cloudflare_hostname              = "factory.example.com"
  cloudflare_access_allowed_email_domains = ["example.com"]
  agents = {
    plain = { image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/plain:example" }
  }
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
override_resource {
  target          = aws_subnet.agents[0]
  override_during = plan
  values          = { id = "subnet-agents0" }
}
override_resource {
  target          = aws_subnet.agents[1]
  override_during = plan
  values          = { id = "subnet-agents1" }
}
override_resource {
  target          = aws_route_table.agents
  override_during = plan
  values          = { id = "rtb-agents0" }
}
override_resource {
  target          = aws_s3_bucket.mind
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-mind" }
}

# Counts of every Cloudflare resource, so each run asserts the whole family at once.
run "island_plans_no_cloudflare_resource" {
  command = plan

  variables {
    existing_vpc_service_placement = "island"
    island_egress                  = "own_nat"
    # S4 requires the existing_service lists to be empty under island placement.
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    # Cleared so the zone lookup (count needs an empty account id) would be planned if the gate were missing.
    cloudflare_account_id = ""
  }

  assert {
    condition     = local.cloudflare_enabled == false
    error_message = "island placement disables Cloudflare even when cloudflare_zone_id is set"
  }
  assert {
    condition = (
      length(cloudflare_zero_trust_access_application.factory) == 0 &&
      length(cloudflare_zero_trust_access_application.webhooks_bypass) == 0 &&
      length(cloudflare_zero_trust_access_application.auth_mcp_bypass) == 0 &&
      length(cloudflare_zero_trust_access_application.api_keys_bypass) == 0
    )
    error_message = "no Access application is planned in island placement"
  }
  assert {
    condition = (
      length(cloudflare_ruleset.api_keys_bypass_rewrite) == 0 &&
      length(cloudflare_ruleset.api_keys_bypass_guard) == 0 &&
      length(cloudflare_ruleset.auth_mcp_ratelimit) == 0 &&
      length(cloudflare_ruleset.api_keys_header_sanitize) == 0
    )
    error_message = "no Cloudflare ruleset is planned in island placement"
  }
  assert {
    condition     = length(cloudflare_workers_script.api_keys_bypass_strip) == 0 && length(cloudflare_workers_route.api_keys_bypass_strip) == 0 && length(data.cloudflare_zone.factory) == 0
    error_message = "no Worker, route or zone lookup is planned in island placement"
  }
  # FACTORY_ACCESS_AUD (ecs.tf) sits in the task definition JSON, which is unknown at plan under the mocked provider, so
  # only the gated output that shares its cloudflare_enabled condition is asserted.
  assert {
    condition     = output.cloudflare_access_aud == ""
    error_message = "cloudflare_access_aud is empty in island placement"
  }
}

run "existing_placement_keeps_cloudflare_baseline" {
  command = plan

  variables {
    ingress_mode = "cloudflare"
  }

  assert {
    condition     = local.cloudflare_enabled == true
    error_message = "existing placement with cloudflare_zone_id keeps Cloudflare enabled"
  }
  assert {
    condition = (
      length(cloudflare_zero_trust_access_application.factory) == 1 &&
      length(cloudflare_zero_trust_access_application.webhooks_bypass) == 1 &&
      length(cloudflare_zero_trust_access_application.auth_mcp_bypass) == 1 &&
      length(cloudflare_zero_trust_access_application.api_keys_bypass) == 1
    )
    error_message = "baseline Access application counts are unchanged"
  }
  assert {
    condition = (
      length(cloudflare_ruleset.api_keys_bypass_rewrite) == 1 &&
      length(cloudflare_ruleset.api_keys_bypass_guard) == 1 &&
      length(cloudflare_ruleset.auth_mcp_ratelimit) == 1 &&
      length(cloudflare_ruleset.api_keys_header_sanitize) == 1 &&
      length(cloudflare_workers_script.api_keys_bypass_strip) == 1 &&
      length(cloudflare_workers_route.api_keys_bypass_strip) == 1
    )
    error_message = "baseline ruleset, Worker and route counts are unchanged"
  }
}

# Baseline for the zone-lookup branch: existing placement with an empty account id still plans the lookup.
run "existing_placement_keeps_zone_lookup" {
  command = plan

  variables {
    cloudflare_account_id = ""
  }

  assert {
    condition     = length(data.cloudflare_zone.factory) == 1
    error_message = "existing placement with an empty cloudflare_account_id still plans the zone lookup"
  }
}

run "island_with_cloudflare_ingress_rejected" {
  command = plan

  variables {
    existing_vpc_service_placement = "island"
    island_egress                  = "own_nat"
    ingress_mode                   = "cloudflare"
    # S4 requires the existing_service lists to be empty under island placement.
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
  }

  expect_failures = [var.existing_vpc_service_placement]
}
