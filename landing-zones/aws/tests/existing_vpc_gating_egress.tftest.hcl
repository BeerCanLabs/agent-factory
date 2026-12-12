# S7: egress gating in existing-VPC mode. Plan-only, mocked providers, example values only.
# Mode runs set existing_vpc_preview = true (and existing_vpc_id) so the not-yet-supported guard is bypassed.
# Mode runs set existing_vpc_preview = true (and existing_vpc_id) so the not-yet-supported guard is bypassed.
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

run "mode_skips_nat_eip_egress_host_and_factory_flow_log" {
  command = plan

  assert {
    condition = alltrue([
      length(aws_nat_gateway.egress) == 0,
      length(aws_eip.nat) == 0,
      length(aws_eip.egress) == 0,
      length(aws_instance.egress_host) == 0,
      length(aws_network_interface.egress_private) == 0,
      length(aws_network_interface.egress_public) == 0,
      length(aws_route.service_default_nat) == 0,
    ])
    error_message = "no NAT gateway, EIP or egress host is planned in the mode"
  }
  assert {
    condition     = alltrue([for f in aws_flow_log.vpc : f.vpc_id != var.existing_vpc_id])
    error_message = "no flow log covers the operator VPC; the only flow log targets the island"
  }
}

run "mode_wiring_uses_existing_ids" {
  command = plan

  variables {
    control_plane_image      = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
    gatekeeper_ingress_image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
    gatekeeper_egress_image  = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
    console_image            = "123456789012.dkr.ecr.us-example-1.amazonaws.com/console:example"
  }

  assert {
    condition     = aws_lb.factory.subnets == toset(["subnet-0e1", "subnet-0e2"]) && aws_security_group.alb.vpc_id == "vpc-0example"
    error_message = "ALB uses the existing edge subnets and VPC"
  }
  assert {
    condition     = alltrue([for m in aws_efs_mount_target.ledger : contains(["subnet-0s1", "subnet-0s2"], m.subnet_id)])
    error_message = "EFS mount targets use the existing service subnets"
  }
  assert {
    condition     = alltrue([for s in [aws_ecs_service.control_plane[0], aws_ecs_service.gatekeeper_egress[0], aws_ecs_service.gatekeeper_ingress[0], aws_ecs_service.console[0]] : one(s.network_configuration).subnets == toset(["subnet-0s1", "subnet-0s2"])])
    error_message = "ECS services use the existing service subnets"
  }
}
