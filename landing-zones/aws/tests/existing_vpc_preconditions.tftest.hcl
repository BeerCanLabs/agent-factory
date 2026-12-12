# Plan-only tests with mocked providers: no credentials, no network. Values are example values only.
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
  egress_mode                      = "nat"
  existing_vpc_preview             = true
  existing_vpc_id                  = "vpc-0example"
  existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
  existing_service_subnet_ids      = ["subnet-0s1", "subnet-0s2"]
  existing_service_route_table_ids = ["rtb-0s1", "rtb-0s2"]
  island_vpc_cidr                  = "10.99.0.0/16"
}


# Passing baseline, reused by every run through these overrides; each failing run replaces what it breaks.
override_data {
  target = data.aws_vpc.existing[0]
  values = {
    cidr_block              = "10.0.0.0/16"
    cidr_block_associations = [{ cidr_block = "100.64.0.0/16", association_id = "a-0", state = "associated" }]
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
  values = {
    associations = [{ main = false, route_table_association_id = "a-1", subnet_id = "subnet-0s2", gateway_id = "" }]
    routes       = [{ cidr_block = "0.0.0.0/0", gateway_id = "", nat_gateway_id = "nat-0example", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }]
  }
}

override_data {
  target = data.aws_subnet.existing_edge[0]
  values = { availability_zone = "us-example-1a" }
}
override_data {
  target = data.aws_subnet.existing_edge[1]
  values = { availability_zone = "us-example-1b" }
}
override_data {
  target = data.aws_subnet.existing_service[0]
  values = { availability_zone = "us-example-1a" }
}
override_data {
  target = data.aws_subnet.existing_service[1]
  values = { availability_zone = "us-example-1b" }
}

run "unset_reads_nothing" {
  command = plan

  variables {
    existing_vpc_id = null
  }

  assert {
    condition     = length(data.aws_vpc.existing) == 0 && length(data.aws_route_table.existing_service) == 0 && length(data.aws_subnet.existing_edge) == 0 && length(data.aws_subnet.existing_service) == 0 && length(terraform_data.existing_vpc_cidr_check) == 0 && length(terraform_data.existing_vpc_route_check) == 0
    error_message = "with existing_vpc_id null no data source is read and no check exists"
  }
}

run "all_checks_pass" {
  command = plan
}

run "overlap_primary_fails" {
  command = plan

  variables {
    island_vpc_cidr = "10.0.0.0/16"
  }

  expect_failures = [terraform_data.existing_vpc_cidr_check]
}

run "overlap_secondary_fails" {
  command = plan

  variables {
    island_vpc_cidr = "100.64.0.0/16"
  }

  expect_failures = [terraform_data.existing_vpc_cidr_check]
}

run "dns_support_off_fails" {
  command = plan

  override_data {
    target = data.aws_vpc.existing[0]
    values = { cidr_block = "10.0.0.0/16", cidr_block_associations = [], enable_dns_support = false, enable_dns_hostnames = true }
  }

  expect_failures = [terraform_data.existing_vpc_dns_check]
}

run "dns_hostnames_off_fails" {
  command = plan

  override_data {
    target = data.aws_vpc.existing[0]
    values = { cidr_block = "10.0.0.0/16", cidr_block_associations = [], enable_dns_support = true, enable_dns_hostnames = false }
  }

  expect_failures = [terraform_data.existing_vpc_dns_check]
}

run "no_default_route_fails" {
  command = plan

  override_data {
    target = data.aws_route_table.existing_service[0]
    values = {
      associations = [{ main = false, route_table_association_id = "a-0", subnet_id = "subnet-0s1", gateway_id = "" }]
      routes       = [{ cidr_block = "10.5.0.0/16", gateway_id = "", nat_gateway_id = "", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "pcx-0example", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }]
    }
  }

  expect_failures = [terraform_data.existing_vpc_route_check]
}

run "igw_default_route_fails" {
  command = plan

  override_data {
    target = data.aws_route_table.existing_service[0]
    values = {
      associations = [{ main = false, route_table_association_id = "a-0", subnet_id = "subnet-0s1", gateway_id = "" }]
      routes       = [{ cidr_block = "0.0.0.0/0", gateway_id = "igw-0example", nat_gateway_id = "", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }]
    }
  }

  expect_failures = [terraform_data.existing_vpc_route_check]
}

run "tgw_default_route_passes" {
  command = plan

  override_data {
    target = data.aws_route_table.existing_service[0]
    values = {
      associations = [{ main = false, route_table_association_id = "a-0", subnet_id = "subnet-0s1", gateway_id = "" }]
      routes       = [{ cidr_block = "0.0.0.0/0", gateway_id = "", nat_gateway_id = "", transit_gateway_id = "tgw-0example", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }]
    }
  }
}

run "firewall_endpoint_default_route_passes" {
  command = plan

  override_data {
    target = data.aws_route_table.existing_service[0]
    values = {
      associations = [{ main = false, route_table_association_id = "a-0", subnet_id = "subnet-0s1", gateway_id = "" }]
      routes       = [{ cidr_block = "0.0.0.0/0", gateway_id = "", nat_gateway_id = "", transit_gateway_id = "", vpc_endpoint_id = "vpce-0example", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }]
    }
  }
}

run "nat_instance_default_route_passes" {
  command = plan

  override_data {
    target = data.aws_route_table.existing_service[0]
    values = {
      associations = [{ main = false, route_table_association_id = "a-0", subnet_id = "subnet-0s1", gateway_id = "" }]
      routes       = [{ cidr_block = "0.0.0.0/0", gateway_id = "", nat_gateway_id = "", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "eni-0example", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "i-0example" }]
    }
  }
}

run "main_route_table_fails" {
  command = plan

  override_data {
    target = data.aws_route_table.existing_service[0]
    values = {
      associations = [{ main = true, route_table_association_id = "a-0", subnet_id = "subnet-0s1", gateway_id = "" }]
      routes       = [{ cidr_block = "0.0.0.0/0", gateway_id = "", nat_gateway_id = "nat-0example", transit_gateway_id = "", vpc_endpoint_id = "", network_interface_id = "", vpc_peering_connection_id = "", egress_only_gateway_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", ipv6_cidr_block = "", local_gateway_id = "", instance_id = "" }]
    }
  }

  expect_failures = [terraform_data.existing_vpc_route_check]
}

run "duplicate_service_azs_fail" {
  command = plan

  override_data {
    target = data.aws_subnet.existing_service[1]
    values = { availability_zone = "us-example-1a" }
  }

  expect_failures = [terraform_data.existing_vpc_az_check]
}

run "duplicate_edge_azs_fail" {
  command = plan

  override_data {
    target = data.aws_subnet.existing_edge[1]
    values = { availability_zone = "us-example-1a" }
  }

  expect_failures = [terraform_data.existing_vpc_az_check]
}
