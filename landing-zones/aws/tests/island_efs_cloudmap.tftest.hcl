# S14: EFS mount targets, the NFS rule and the Cloud Map namespace on the island. Plan-only, mocked providers, example values only.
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
  target = data.aws_subnet.existing_service[0]
  values = { availability_zone = "us-example-1a", cidr_block = "10.0.0.0/24" }
}
override_data {
  target = data.aws_subnet.existing_service[1]
  values = { availability_zone = "us-example-1b", cidr_block = "10.0.1.0/24" }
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

override_resource {
  target          = aws_subnet.island_service[0]
  override_during = plan
  values          = { id = "subnet-svc0", cidr_block = "10.99.0.0/24" }
}
override_resource {
  target          = aws_subnet.island_service[1]
  override_during = plan
  values          = { id = "subnet-svc1", cidr_block = "10.99.1.0/24" }
}

# AC1/AC2: island placement. One mount target per AZ in the island service subnets, the NFS 2049 rule, the namespace in
# the island VPC and no zone association.
run "island_efs_and_namespace" {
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
    condition     = length(aws_efs_mount_target.ledger) == var.az_count && aws_efs_mount_target.ledger[0].subnet_id == "subnet-svc0" && aws_efs_mount_target.ledger[1].subnet_id == "subnet-svc1"
    error_message = "island placement: one mount target per AZ, in the island service subnets"
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.rules["efs_from_cp"].from_port == 2049 && aws_vpc_security_group_ingress_rule.rules["efs_from_cp"].to_port == 2049
    error_message = "island placement: the efs security group allows NFS 2049"
  }
  assert {
    condition     = aws_service_discovery_private_dns_namespace.factory.vpc == "vpc-island0"
    error_message = "island placement: the namespace is in the island VPC"
  }
  assert {
    condition     = length(aws_route53_zone_association.island) == 0
    error_message = "island placement: no island zone association"
  }
  assert {
    condition     = length(aws_route53_zone_association.edge) == 1 && aws_route53_zone_association.edge[0].vpc_id == "vpc-0example"
    error_message = "island placement: the zone is associated with the edge VPC so the gatekeepers resolve the control plane"
  }
}

# AC3: placement existing keeps the baseline counts.
run "existing_placement_baseline" {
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
    condition     = length(aws_efs_mount_target.ledger) == var.az_count && aws_efs_mount_target.ledger[0].subnet_id == "subnet-0s1" && aws_efs_mount_target.ledger[1].subnet_id == "subnet-0s2"
    error_message = "placement existing: mount targets stay in the operator's service subnets"
  }
  assert {
    condition     = aws_service_discovery_private_dns_namespace.factory.vpc == "vpc-0example" && length(aws_route53_zone_association.island) == 1
    error_message = "placement existing: namespace in the operator's VPC and the island zone association kept"
  }
  assert {
    condition     = length(aws_route53_zone_association.edge) == 0
    error_message = "placement existing: no edge zone association"
  }
}

# Any other placement (no existing VPC): no edge zone association.
run "default_no_edge_association" {
  command = plan

  assert {
    condition     = length(aws_route53_zone_association.edge) == 0
    error_message = "default placement: no edge zone association"
  }
}
