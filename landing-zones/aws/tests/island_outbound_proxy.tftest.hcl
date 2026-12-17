# S20: the control plane outbound HTTPS proxy variable is set only in island placement, and only when the input is set. Plan-only, mocked providers, example values only.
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

run "island_with_proxy_sets_env" {
  command = plan

  variables {
    egress_mode                        = "nat"
    existing_vpc_id                    = "vpc-0example"
    existing_edge_subnet_ids           = ["subnet-0e1", "subnet-0e2"]
    island_vpc_cidr                    = "10.99.0.0/16"
    existing_vpc_service_placement     = "island"
    island_egress                      = "own_nat"
    control_plane_outbound_https_proxy = "http://proxy.example.internal:8081"
  }

  assert {
    condition     = length(local.control_plane_outbound_proxy_env) == 1 && local.control_plane_outbound_proxy_env[0].name == "FACTORY_OUTBOUND_HTTPS_PROXY" && local.control_plane_outbound_proxy_env[0].value == "http://proxy.example.internal:8081"
    error_message = "island with the input set: FACTORY_OUTBOUND_HTTPS_PROXY is the example proxy URL"
  }
}

run "island_without_proxy_sets_nothing" {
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
    condition     = length(local.control_plane_outbound_proxy_env) == 0
    error_message = "island with the input unset: no proxy variable"
  }
}

run "non_island_ignores_proxy_input" {
  command = plan

  variables {
    egress_mode                        = "nat"
    control_plane_outbound_https_proxy = "http://proxy.example.internal:8081"
  }

  assert {
    condition     = length(local.control_plane_outbound_proxy_env) == 0
    error_message = "default placement: the proxy variable is never set, even when the input is"
  }
}

run "malformed_proxy_input_is_rejected" {
  command = plan

  variables {
    egress_mode                        = "nat"
    control_plane_outbound_https_proxy = "proxy.example.internal"
  }

  expect_failures = [var.control_plane_outbound_https_proxy]
}

run "proxy_input_without_host_is_rejected" {
  command = plan

  variables {
    egress_mode                        = "nat"
    control_plane_outbound_https_proxy = "http://:8081"
  }

  expect_failures = [var.control_plane_outbound_https_proxy]
}

run "island_via_gatekeeper_sets_proxy_and_service_key_auth" {
  command = plan

  variables {
    egress_mode                           = "nat"
    existing_vpc_id                       = "vpc-0example"
    existing_edge_subnet_ids              = ["subnet-0e1", "subnet-0e2"]
    island_vpc_cidr                       = "10.99.0.0/16"
    existing_vpc_service_placement        = "island"
    island_egress                         = "own_nat"
    control_plane_outbound_via_gatekeeper = true
    control_plane_tunnel_hosts            = ["login.example.com"]
  }

  assert {
    condition     = length(local.control_plane_outbound_proxy_env) == 2 && local.control_plane_outbound_proxy_env[0].name == "FACTORY_OUTBOUND_HTTPS_PROXY" && local.control_plane_outbound_proxy_env[0].value == local.gatekeeper_egress_url && local.control_plane_outbound_proxy_env[1].name == "FACTORY_OUTBOUND_HTTPS_PROXY_AUTH" && local.control_plane_outbound_proxy_env[1].value == "service-key"
    error_message = "via the gatekeeper: the proxy is the gatekeeper-egress URL and the auth mode is service-key"
  }
}

run "via_gatekeeper_needs_tunnel_hosts" {
  command = plan

  variables {
    egress_mode                           = "nat"
    existing_vpc_id                       = "vpc-0example"
    existing_edge_subnet_ids              = ["subnet-0e1", "subnet-0e2"]
    island_vpc_cidr                       = "10.99.0.0/16"
    existing_vpc_service_placement        = "island"
    island_egress                         = "own_nat"
    control_plane_outbound_via_gatekeeper = true
  }

  expect_failures = [var.control_plane_outbound_via_gatekeeper]
}

run "via_gatekeeper_excludes_explicit_proxy" {
  command = plan

  variables {
    egress_mode                           = "nat"
    existing_vpc_id                       = "vpc-0example"
    existing_edge_subnet_ids              = ["subnet-0e1", "subnet-0e2"]
    island_vpc_cidr                       = "10.99.0.0/16"
    existing_vpc_service_placement        = "island"
    island_egress                         = "own_nat"
    control_plane_outbound_via_gatekeeper = true
    control_plane_tunnel_hosts            = ["login.example.com"]
    control_plane_outbound_https_proxy    = "http://proxy.example.internal:8081"
  }

  expect_failures = [var.control_plane_outbound_via_gatekeeper]
}

run "tunnel_hosts_must_be_plain_hostnames" {
  command = plan

  variables {
    control_plane_tunnel_hosts = ["https://login.example.com/path"]
  }

  expect_failures = [var.control_plane_tunnel_hosts]
}
