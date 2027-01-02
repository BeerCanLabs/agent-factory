# S9: the ALB on the island is internal, in the front-door subnets, with an SG that admits only those subnets.
# Plan-only, mocked providers, example values only.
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
  target          = aws_subnet.island_front_door[0]
  override_during = plan
  values          = { id = "subnet-fd0" }
}
override_resource {
  target          = aws_subnet.island_front_door[1]
  override_during = plan
  values          = { id = "subnet-fd1" }
}
override_resource {
  target          = aws_s3_bucket.mind
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-mind" }
}

run "existing_placement_alb_is_baseline" {
  command = plan

  assert {
    condition     = aws_lb.factory[0].internal == false && toset(aws_lb.factory[0].subnets) == toset(["subnet-0e1", "subnet-0e2"])
    error_message = "placement existing: the ALB keeps var.alb_internal and the operator's edge subnets"
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.alb_from_proxy) == 2 && length(aws_vpc_security_group_ingress_rule.alb_from_island_front_door) == 0
    error_message = "placement existing: the ingress_cidrs rules (443 and 80) are unchanged and no island rule exists"
  }
  assert {
    condition     = aws_security_group.alb.vpc_id == "vpc-0example"
    error_message = "placement existing: the ALB SG stays in the existing VPC"
  }
}

run "island_alb_internal_in_front_door_subnets" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
  }

  assert {
    condition     = aws_lb.factory[0].internal == true
    error_message = "island: the ALB is internal"
  }
  assert {
    condition     = aws_security_group.alb.vpc_id == "vpc-island0"
    error_message = "island: the ALB SG is in the island VPC"
  }
  assert {
    condition     = toset(aws_lb.factory[0].subnets) == toset(["subnet-fd0", "subnet-fd1"])
    error_message = "island: the ALB sits in the island front-door subnets"
  }
}

run "island_alb_internal_even_if_alb_internal_false" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    alb_internal                     = false
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
  }

  assert {
    condition     = aws_lb.factory[0].internal == true
    error_message = "island: the ALB is forced internal"
  }
}

run "island_sg_admits_only_front_door_subnets" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.alb_from_proxy) == 0 && length(aws_vpc_security_group_ingress_rule.alb_from_proxy_v6) == 0
    error_message = "island: the alb_from_proxy rules are gated off"
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.alb_from_island_front_door) == 4
    error_message = "island: one rule per front-door subnet for each of 443 and 80"
  }
  assert {
    condition     = alltrue([for k, r in aws_vpc_security_group_ingress_rule.alb_from_island_front_door : contains(local.island_front_door_subnet_cidrs, r.cidr_ipv4) && contains([443, 80], r.from_port) && r.from_port == r.to_port])
    error_message = "island: every ALB ingress rule is 443 or 80 from a front-door subnet CIDR"
  }
  assert {
    condition     = toset([for k, r in aws_vpc_security_group_ingress_rule.alb_from_island_front_door : r.from_port]) == toset([443, 80])
    error_message = "island: both 443 and 80 are admitted"
  }
  assert {
    condition     = alltrue([for k, r in aws_vpc_security_group_ingress_rule.alb_from_island_front_door : r.cidr_ipv4 != "192.0.2.0/24"])
    error_message = "island: no ALB ingress rule uses ingress_cidrs"
  }
}
