# S11: ECS services and security groups on the island (option A): service subnets, egress-task subnets, island VPC.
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

override_resource {
  target          = aws_security_group.agents
  override_during = plan
  values          = { id = "sg-agents0" }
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
override_resource {
  target          = aws_subnet.island_egress_task[0]
  override_during = plan
  values          = { id = "subnet-egr0", cidr_block = "10.99.50.0/24" }
}
override_resource {
  target          = aws_subnet.island_egress_task[1]
  override_during = plan
  values          = { id = "subnet-egr1", cidr_block = "10.99.51.0/24" }
}

# Note: a resource's depends_on is not exposed in a plan, so the S11 ordering of the ECS services after the island route
# table associations and the S3 gateway endpoint (ecs.tf) is covered by the private-network conformance test instead.

# AC1: option A. Services use the island service subnets, gatekeeper-egress the egress-task subnets, all in the island VPC.
run "option_a_services_on_island" {
  command = plan

  variables {
    egress_mode                    = "nat"
    existing_vpc_id                = "vpc-0example"
    existing_edge_subnet_ids       = ["subnet-0e1", "subnet-0e2"]
    island_vpc_cidr                = "10.99.0.0/16"
    existing_vpc_service_placement = "island"
    island_egress                  = "own_nat"
    control_plane_image            = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
    gatekeeper_ingress_image       = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
    gatekeeper_egress_image        = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
  }

  assert {
    condition     = local.service_subnet_ids == tolist(["subnet-svc0", "subnet-svc1"]) && local.service_subnet_cidrs[0] == "10.99.0.0/24"
    error_message = "island placement: the service subnets are the island service subnets"
  }
  assert {
    condition     = local.gatekeeper_egress_subnet_ids == tolist(["subnet-egr0", "subnet-egr1"])
    error_message = "option A: gatekeeper-egress runs in the egress-task subnets"
  }
  assert {
    condition     = toset(one(aws_ecs_service.gatekeeper_egress[0].network_configuration).subnets) == toset(["subnet-egr0", "subnet-egr1"])
    error_message = "the gatekeeper-egress service uses the egress-task subnets"
  }
  assert {
    condition     = toset(one(aws_ecs_service.gatekeeper_ingress[0].network_configuration).subnets) == toset(["subnet-svc0", "subnet-svc1"]) && toset(one(aws_ecs_service.control_plane[0].network_configuration).subnets) == toset(["subnet-svc0", "subnet-svc1"])
    error_message = "the other services use the island service subnets"
  }
  assert {
    condition     = alltrue([for sg in [aws_security_group.control_plane, aws_security_group.gatekeeper_egress, aws_security_group.gatekeeper_ingress, aws_security_group.efs] : sg.vpc_id == "vpc-island0"])
    error_message = "the service security groups are in the island VPC"
  }
  assert {
    condition     = local.agents_same_vpc_as_services && local.service_subnet_cidrs == tolist(["10.99.0.0/24", "10.99.1.0/24"])
    error_message = "option A: agents and services share a VPC (group references apply) and the service CIDR local lists only the island service subnets"
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.rules["gw_from_cp"].from_port == 8081 && local.ingress["gw_from_ag"][2] == "sg-agents0" && local.ingress["cp_from_ag"][2] == "sg-agents0"
    error_message = "8081 into gatekeeper-egress is limited by security group reference to the control plane and the agents"
  }
}
