# Requires Terraform >= 1.11 (override_during in override_resource blocks); CI pins setup-terraform to 1.12.x.
# Plan-only tests with mocked providers: no credentials, no network, no live AWS. Values are example values only.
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

# S1 locals refactor: every tier local (edge/service/agents) resolves to the factory VPC and factory subnets, so each
# consumer in network.tf still points at them. Ids are pinned so plan-time values can be compared.
override_resource {
  target          = aws_vpc.factory[0]
  override_during = plan
  values          = { id = "vpc-example0" }
}
override_resource {
  target          = aws_subnet.edge[0]
  override_during = plan
  values          = { id = "subnet-edge0" }
}
override_resource {
  target          = aws_subnet.service[0]
  override_during = plan
  values          = { id = "subnet-service0" }
}
override_resource {
  target          = aws_subnet.agents[0]
  override_during = plan
  values          = { id = "subnet-agents0" }
}
override_resource {
  target          = aws_subnet.edge[1]
  override_during = plan
  values          = { id = "subnet-edge1" }
}
override_resource {
  target          = aws_subnet.service[1]
  override_during = plan
  values          = { id = "subnet-service1" }
}
override_resource {
  target          = aws_subnet.agents[1]
  override_during = plan
  values          = { id = "subnet-agents1" }
}



run "tier_locals_resolve_to_factory_vpc" {
  command = plan

  assert {
    condition = alltrue([
      aws_internet_gateway.factory[0].vpc_id == "vpc-example0",
      aws_subnet.edge[0].vpc_id == "vpc-example0",
      aws_route_table.edge[0].vpc_id == "vpc-example0",
      aws_security_group.alb.vpc_id == "vpc-example0",
    ])
    error_message = "edge tier must resolve to the factory VPC"
  }
  assert {
    condition = alltrue([
      aws_subnet.service[0].vpc_id == "vpc-example0",
      aws_route_table.service_private[0].vpc_id == "vpc-example0",
      aws_security_group.control_plane.vpc_id == "vpc-example0",
      aws_security_group.gatekeeper_egress.vpc_id == "vpc-example0",
      aws_security_group.gatekeeper_ingress.vpc_id == "vpc-example0",
      aws_security_group.efs.vpc_id == "vpc-example0",
      aws_vpc_endpoint.s3_services[0].vpc_id == "vpc-example0",
      aws_vpc_endpoint.dynamodb[0].vpc_id == "vpc-example0",
      aws_service_discovery_private_dns_namespace.factory.vpc == "vpc-example0",
    ])
    error_message = "service tier must resolve to the factory VPC"
  }
  assert {
    condition = alltrue([
      aws_subnet.agents[0].vpc_id == "vpc-example0",
      aws_route_table.agents.vpc_id == "vpc-example0",
      aws_security_group.agents.vpc_id == "vpc-example0",
      aws_security_group.endpoints.vpc_id == "vpc-example0",
      aws_vpc_endpoint.interface["ecr.api"].vpc_id == "vpc-example0",
      aws_vpc_endpoint.s3.vpc_id == "vpc-example0",
    ])
    error_message = "agents tier must resolve to the factory VPC"
  }
}

run "tier_subnet_locals_resolve_to_factory_subnets" {
  command = plan

  assert {
    condition = alltrue([
      aws_route_table_association.edge[0].subnet_id == "subnet-edge0",
      aws_route_table_association.service[0].subnet_id == "subnet-service0",
      aws_route_table_association.agents[0].subnet_id == "subnet-agents0",
    ])
    error_message = "each tier association must use its own factory subnet"
  }
  assert {
    condition     = contains(aws_vpc_endpoint.interface["ecr.api"].subnet_ids, "subnet-agents0")
    error_message = "interface endpoints must sit in the agent subnets"
  }
  assert {
    condition = alltrue([
      aws_subnet.edge[0].cidr_block == cidrsubnet(var.vpc_cidr, 8, 20),
      aws_subnet.service[0].cidr_block == cidrsubnet(var.vpc_cidr, 8, 0),
      aws_subnet.agents[0].cidr_block == cidrsubnet(var.vpc_cidr, 8, 10),
    ])
    error_message = "subnet CIDRs must be unchanged"
  }
}

run "vpc_cidr_consumers_unchanged" {
  command = plan

  assert {
    condition = alltrue([
      aws_vpc_security_group_egress_rule.service["alb_vpc"].cidr_ipv4 == var.vpc_cidr,
      aws_vpc_security_group_egress_rule.service["cp_vpc"].cidr_ipv4 == var.vpc_cidr,
      aws_vpc_security_group_ingress_rule.rules["ep_from_vpc"].cidr_ipv4 == var.vpc_cidr,
    ])
    error_message = "rules that name the VPC CIDR must be unchanged"
  }
  # ep_from_vpc sits on the endpoints SG (agents tier), so it must resolve the agents tier CIDR, not the service tier's.
  assert {
    condition = alltrue([
      aws_vpc_security_group_ingress_rule.rules["ep_from_vpc"].cidr_ipv4 == local.agents_vpc_cidr,
      aws_security_group.endpoints.vpc_id == local.agents_vpc_id,
    ])
    error_message = "ep_from_vpc must use the agents tier CIDR and the agents tier endpoints SG"
  }
}

# S2: the remaining consumers (alb, ecs, egress, observability, storage) read the tier locals and still resolve to the
# factory VPC and subnets, so default-mode plans are unchanged.
run "remaining_consumers_resolve_to_factory_network" {
  command = plan

  assert {
    condition = alltrue([
      aws_lb_target_group.control[0].vpc_id == "vpc-example0",
      aws_efs_mount_target.ledger[0].subnet_id == "subnet-service0",
      aws_security_group.egress_host[0].vpc_id == "vpc-example0",
      aws_security_group.egress_edge[0].vpc_id == "vpc-example0",
      aws_network_interface.egress_private[0].subnet_id == "subnet-service0",
      aws_network_interface.egress_public[0].subnet_id == "subnet-edge0",
      aws_flow_log.vpc[0].vpc_id == "vpc-example0",
    ])
    error_message = "alb, egress, observability and storage must resolve to the factory network via tier locals"
  }
}

# S2: the optional garrison and console target groups also read the service tier VPC local.
run "optional_target_groups_resolve_to_factory_vpc" {
  command = plan

  variables {
    enable_garrison   = true
    garrison_image    = "123456789012.dkr.ecr.us-example-1.amazonaws.com/garrison:example"
    garrison_hostname = "garrison.example.com"
    console_image     = "123456789012.dkr.ecr.us-example-1.amazonaws.com/console:example"
  }

  assert {
    condition = alltrue([
      aws_lb_target_group.garrison[0].vpc_id == "vpc-example0",
      aws_lb_target_group.console[0].vpc_id == "vpc-example0",
    ])
    error_message = "garrison and console target groups must resolve to the factory VPC via the service tier local"
  }
}

# S2 plan identity: the ALB, ECS and egress user_data consumers read the tier locals, so their resolved ids and values pin to
# the factory subnets (the second-AZ subnet ids are pinned above so every id is known at plan time). A direct aws_subnet or aws_vpc reference would not change
# these default-mode values, so each assertion names the resolved id, not the resource it came from.
run "alb_ecs_and_egress_user_data_resolve_through_locals" {
  command = plan

  variables {
    control_plane_image      = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
    gatekeeper_ingress_image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
    gatekeeper_egress_image  = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
  }

  assert {
    condition     = aws_lb.factory[0].subnets == toset(["subnet-edge0", "subnet-edge1"]) && local.edge_subnet_ids == tolist(["subnet-edge0", "subnet-edge1"])
    error_message = "ALB subnets must resolve to the edge tier local"
  }
  assert {
    condition = alltrue([
      aws_ecs_service.control_plane[0].network_configuration[0].subnets == toset(["subnet-service0", "subnet-service1"]),
      aws_ecs_service.gatekeeper_egress[0].network_configuration[0].subnets == toset(["subnet-service0"]),
      local.service_subnet_ids == tolist(["subnet-service0", "subnet-service1"]),
    ])
    error_message = "ECS services must resolve to the service tier local"
  }
  # FACTORY_ECS_SUBNETS is join(",", local.agents_subnet_ids); the task definition JSON is not known at plan time under the
  # mocked provider, so the local it reads is pinned instead.
  assert {
    condition     = local.agents_subnet_ids == ["subnet-agents0", "subnet-agents1"] && join(",", local.agents_subnet_ids) == "subnet-agents0,subnet-agents1"
    error_message = "FACTORY_ECS_SUBNETS must be built from the agents tier local"
  }
  assert {
    condition = alltrue([
      strcontains(aws_instance.egress_host[0].user_data, "ip route replace 10.42.0.0/16 via 10.42.0.1 dev"),
      strcontains(aws_instance.egress_host[0].user_data, "ip route replace default via 10.42.20.1 dev"),
      local.service_vpc_cidr == var.vpc_cidr,
      local.service_subnet_cidrs[0] == "10.42.0.0/24",
      local.edge_subnet_cidrs[0] == "10.42.20.0/24",
    ])
    error_message = "egress user_data vpc_cidr, private_gw and public_gw must come from the tier locals"
  }
}

run "nat_gateway_resolves_to_edge_subnet" {
  command = plan

  variables {
    egress_mode = "nat"
  }

  assert {
    condition     = aws_nat_gateway.egress[0].subnet_id == "subnet-edge0"
    error_message = "NAT gateway must sit in the resolved edge subnet"
  }
}
