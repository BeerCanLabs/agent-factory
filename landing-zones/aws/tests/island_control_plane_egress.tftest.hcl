# S19: control plane egress under island placement (8081 to gatekeeper-egress, no 443/80 to the internet) and the feature-driven gatekeeper-egress allowlist. Plan-only, mocked providers, example values only.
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
  target = data.aws_subnet.existing_edge[2]
  values = { availability_zone = "us-example-1c", cidr_block = "10.0.22.0/24" }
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
  values = { availability_zone = "us-example-1a", cidr_block = "10.99.200.0/24" }
}
override_data {
  target = data.aws_subnet.existing_egress[1]
  values = { availability_zone = "us-example-1b", cidr_block = "10.99.201.0/24" }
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

run "island_option_a_control_plane_egress" {
  command = plan

  variables {
    egress_mode                    = "nat"
    existing_vpc_id                = "vpc-0example"
    existing_edge_subnet_ids       = ["subnet-0e1", "subnet-0e2"]
    island_vpc_cidr                = "10.99.0.0/16"
    existing_vpc_service_placement = "island"
    island_egress                  = "own_nat"
  }

  assert {
    condition     = !contains(keys(aws_vpc_security_group_egress_rule.service), "cp_https") && !contains(keys(aws_vpc_security_group_egress_rule.service), "cp_http")
    error_message = "island: the control plane has no 443 or 80 egress to the internet"
  }
  assert {
    condition     = alltrue([for k, r in aws_vpc_security_group_egress_rule.service : r.cidr_ipv4 != "0.0.0.0/0" if startswith(k, "cp_")])
    error_message = "island: no control plane egress rule targets 0.0.0.0/0"
  }
  assert {
    condition     = length(aws_vpc_security_group_egress_rule.control_plane_to_gatekeeper_egress_sg) == 1 && one(aws_vpc_security_group_egress_rule.control_plane_to_gatekeeper_egress_sg).from_port == 8081 && one(aws_vpc_security_group_egress_rule.control_plane_to_gatekeeper_egress_sg).to_port == 8081
    error_message = "island option A: the control plane has one 8081 egress rule to the gatekeeper-egress security group"
  }
  assert {
    condition     = length(aws_vpc_security_group_egress_rule.control_plane_to_s3_dynamodb) == 2 && alltrue([for r in aws_vpc_security_group_egress_rule.control_plane_to_s3_dynamodb : r.from_port == 443 && r.to_port == 443 && r.cidr_ipv4 == null])
    error_message = "island: the control plane has 443 egress to the S3 and DynamoDB prefix lists only, no CIDR"
  }
  assert {
    condition     = contains(keys(aws_vpc_security_group_egress_rule.service), "gw_https") && contains(keys(aws_vpc_security_group_egress_rule.service), "dm_https")
    error_message = "island: the gatekeeper-egress and gatekeeper-ingress keep their own 443 egress"
  }
}

run "island_option_b_control_plane_egress" {
  command = plan

  variables {
    egress_mode                     = "nat"
    existing_vpc_id                 = "vpc-0example"
    existing_edge_subnet_ids        = ["subnet-0e1", "subnet-0e2"]
    island_vpc_cidr                 = "10.99.0.0/16"
    existing_vpc_service_placement  = "island"
    island_egress                   = "operator_nat"
    existing_egress_subnet_ids      = ["subnet-0n1", "subnet-0n2"]
    existing_egress_route_table_ids = ["rtb-0n1", "rtb-0n2"]
  }

  assert {
    condition     = !contains(keys(aws_vpc_security_group_egress_rule.service), "cp_https") && !contains(keys(aws_vpc_security_group_egress_rule.service), "cp_http")
    error_message = "island option B: the control plane has no 443 or 80 egress to the internet"
  }
  assert {
    condition     = length(aws_vpc_security_group_egress_rule.control_plane_to_gatekeeper_egress) == 2 && length(aws_vpc_security_group_egress_rule.control_plane_to_gatekeeper_egress_sg) == 0
    error_message = "island option B: one 8081 CIDR rule per operator egress subnet, and no security group rule"
  }
}

# AC3: default mode keeps the baseline rule set.
run "default_mode_baseline_unchanged" {
  command = plan

  variables {
    egress_mode = "nat"
  }

  assert {
    condition     = contains(keys(aws_vpc_security_group_egress_rule.service), "cp_https") && contains(keys(aws_vpc_security_group_egress_rule.service), "cp_http") && contains(keys(aws_vpc_security_group_egress_rule.service), "cp_vpc")
    error_message = "default mode: the control plane keeps its vpc, 443 and 80 egress rules"
  }
  assert {
    condition     = length(aws_vpc_security_group_egress_rule.control_plane_to_gatekeeper_egress_sg) == 0 && length(aws_vpc_security_group_egress_rule.control_plane_to_gatekeeper_egress) == 0
    error_message = "default mode adds no 8081 control plane egress rule"
  }
  assert {
    condition     = length(aws_vpc_security_group_egress_rule.control_plane_to_s3_dynamodb) == 0
    error_message = "default mode adds no gateway endpoint egress rule"
  }
  assert {
    condition     = local.gatekeeper_egress_allowlist == var.gatekeeper_egress_routes
    error_message = "default mode: the allowlist is the baseline routes, byte for byte"
  }
}

# AC2: the allowlist follows the enabled features.
run "features_off_adds_no_hosts" {
  command = plan

  variables {
    egress_mode = "nat"
  }

  assert {
    condition     = toset([for r in jsondecode(local.gatekeeper_egress_allowlist) : r.id]) == toset(["anthropic", "openai", "models"])
    error_message = "no feature enabled: only the model routes"
  }
}

run "discord_only" {
  command = plan

  variables {
    egress_mode           = "nat"
    enable_discord_egress = true
  }

  assert {
    condition     = strcontains(local.gatekeeper_egress_allowlist, "discord.com") && !strcontains(local.gatekeeper_egress_allowlist, "api.github.com") && !strcontains(local.gatekeeper_egress_allowlist, "google")
    error_message = "discord enabled: discord.com is present, github and google hosts are absent"
  }
  assert {
    condition     = one([for r in jsondecode(local.gatekeeper_egress_allowlist) : r if r.id == "discord"]).stripSignInLinks == true && one([for r in jsondecode(local.gatekeeper_egress_allowlist) : r if r.id == "discord"]).maxContentChars == 2000
    error_message = "the discord route matches the built-in feature_route_catalog_default, including stripSignInLinks and maxContentChars"
  }
}

run "github_only" {
  command = plan

  variables {
    egress_mode          = "nat"
    enable_github_egress = true
  }

  assert {
    condition     = strcontains(local.gatekeeper_egress_allowlist, "api.github.com") && !strcontains(local.gatekeeper_egress_allowlist, "discord.com") && !strcontains(local.gatekeeper_egress_allowlist, "google")
    error_message = "github enabled: api.github.com is present, discord and google hosts are absent"
  }
}

run "signin_google_only" {
  command = plan

  variables {
    egress_mode             = "nat"
    signin_egress_providers = ["google"]
  }

  assert {
    condition     = strcontains(local.gatekeeper_egress_allowlist, "accounts.google.com") && strcontains(local.gatekeeper_egress_allowlist, "oauth2.googleapis.com") && !strcontains(local.gatekeeper_egress_allowlist, "discord.com") && !strcontains(local.gatekeeper_egress_allowlist, "api.github.com")
    error_message = "google sign-in enabled: only the google hosts are added"
  }
}

run "unsupported_signin_provider_rejected" {
  command = plan

  variables {
    egress_mode             = "nat"
    signin_egress_providers = ["example-idp"]
  }

  expect_failures = [var.signin_egress_providers]
}
