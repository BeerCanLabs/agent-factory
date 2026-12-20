# S12: the island NLB fronts the ALB: internal, TCP 443, alb-type target group with preserve_client_ip false, no security group.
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



# security_groups is computed when unset, so the plan value is unknown unless overridden. The override supplies only the
# computed default: a security_groups argument in the configuration would take precedence and fail the assertion.
override_resource {
  target          = aws_lb.island_nlb[0]
  override_during = plan
  values          = {
    arn             = "arn:aws:elasticloadbalancing:us-example-1:123456789012:loadbalancer/net/example/0000000000000000"
    security_groups = []
  }
}

override_resource {
  target          = aws_lb.factory[0]
  override_during = plan
  values          = { arn = "arn:aws:elasticloadbalancing:us-example-1:123456789012:loadbalancer/app/factory/example" }
}

run "existing_placement_has_no_nlb" {
  command = plan

  assert {
    condition     = length(aws_lb.island_nlb) == 0 && length(aws_lb_listener.island_nlb_tcp) == 0 && length(aws_lb_target_group.island_nlb_alb) == 0 && length(aws_lb_target_group_attachment.island_nlb_alb) == 0
    error_message = "placement existing: no NLB, listener, target group or attachment"
  }
}

run "island_nlb_is_internal_network_lb_in_front_door_subnets" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
  }

  assert {
    condition     = aws_lb.island_nlb[0].load_balancer_type == "network" && aws_lb.island_nlb[0].internal == true
    error_message = "island: the NLB is an internal network load balancer"
  }
  assert {
    condition     = toset(aws_lb.island_nlb[0].subnets) == toset(["subnet-fd0", "subnet-fd1"])
    error_message = "island: the NLB sits in the front-door subnets"
  }
  assert {
    condition     = length(aws_lb.island_nlb[0].security_groups) == 0
    error_message = "island: the NLB has no security groups"
  }
}

run "island_nlb_targets_alb_on_443_without_client_ip" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
  }

  assert {
    condition     = aws_lb_listener.island_nlb_tcp[0].port == 443 && aws_lb_listener.island_nlb_tcp[0].protocol == "TCP"
    error_message = "island: the NLB listens on TCP 443"
  }
  assert {
    condition     = aws_lb_target_group.island_nlb_alb[0].target_type == "alb" && aws_lb_target_group.island_nlb_alb[0].port == 443 && aws_lb_target_group.island_nlb_alb[0].protocol == "TCP"
    error_message = "island: the target group is alb type on TCP 443"
  }
  assert {
    condition     = aws_lb_target_group.island_nlb_alb[0].preserve_client_ip == "false"
    error_message = "island: preserve_client_ip is false"
  }
  assert {
    condition     = aws_lb_target_group_attachment.island_nlb_alb[0].port == 443
    error_message = "island: the ALB is registered on 443"
  }
  assert {
    condition     = aws_lb_target_group_attachment.island_nlb_alb[0].target_id == "arn:aws:elasticloadbalancing:us-example-1:123456789012:loadbalancer/app/factory/example"
    error_message = "island: the registered target is the ALB"
  }
  assert {
    condition     = aws_lb_target_group.island_nlb_alb[0].vpc_id == "vpc-island0"
    error_message = "island: the NLB target group is in the island VPC, with the ALB"
  }
}

# S15: the NLB health check is HTTP on port 80 with matcher 200-399 (docs/island-privatelink-investigation.md, E0(d)), never 443.
run "island_nlb_health_check_is_http_80_200_399" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
  }

  assert {
    condition     = aws_lb_target_group.island_nlb_alb[0].health_check[0].protocol == "HTTP"
    error_message = "island: the NLB health check protocol is HTTP"
  }
  assert {
    condition     = aws_lb_target_group.island_nlb_alb[0].health_check[0].port == "80"
    error_message = "island: the NLB health check port is 80, not 443"
  }
  assert {
    condition     = aws_lb_target_group.island_nlb_alb[0].health_check[0].matcher == "200-399"
    error_message = "island: the NLB health check matcher is 200-399"
  }
}

run "island_alb_port_80_is_open_to_front_door_subnets_only" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.alb_from_proxy) == 0 && length(aws_vpc_security_group_ingress_rule.alb_from_proxy_v6) == 0
    error_message = "island: no ALB ingress rule from the client CIDRs or the internet"
  }
  assert {
    condition     = alltrue([for k, r in aws_vpc_security_group_ingress_rule.alb_from_island_front_door : r.from_port == 443 || r.from_port == 80])
    error_message = "island: the ALB admits only 443 and 80, from the front-door subnets"
  }
  assert {
    condition     = length([for k, r in aws_vpc_security_group_ingress_rule.alb_from_island_front_door : r if r.from_port == 80]) == length(local.island_front_door_subnet_cidrs)
    error_message = "island: one port 80 rule per front-door subnet"
  }
  assert {
    condition     = alltrue([for k, r in aws_vpc_security_group_ingress_rule.alb_from_island_front_door : contains(local.island_front_door_subnet_cidrs, r.cidr_ipv4)])
    error_message = "island: every ALB ingress rule admits only a front-door subnet CIDR"
  }
}
