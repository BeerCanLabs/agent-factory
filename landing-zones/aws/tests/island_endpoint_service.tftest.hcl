# S16: the island NLB is an endpoint service (no acceptance, this account only) and the operator VPC gets an interface endpoint in the edge subnets.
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

override_data {
  target = data.aws_caller_identity.current[0]
  values = { account_id = "123456789012" }
}

override_resource {
  target          = aws_vpc_endpoint_service.island[0]
  override_during = plan
  values          = { service_name = "com.amazonaws.vpce.us-example-1.vpce-svc-0example" }
}

override_resource {
  target          = aws_security_group.island_consumer_endpoint[0]
  override_during = plan
  values          = { id = "sg-example-island-consumer" }
}

override_resource {
  target          = aws_vpc_endpoint.island_consumer[0]
  override_during = plan
  values          = { dns_entry = [{ dns_name = "vpce-0example-a.vpce-svc-0example.us-example-1.vpce.example.com", hosted_zone_id = "Z0EXAMPLE" }, { dns_name = "vpce-0example-b.vpce-svc-0example.us-example-1.vpce.example.com", hosted_zone_id = "Z0EXAMPLE" }] }
}

run "existing_placement_has_no_endpoint_service" {
  command = plan

  assert {
    condition     = length(aws_vpc_endpoint_service.island) == 0 && length(aws_vpc_endpoint.island_consumer) == 0 && length(aws_security_group.island_consumer_endpoint) == 0 && length(aws_vpc_security_group_ingress_rule.island_consumer_endpoint_https) == 0 && length(data.aws_caller_identity.current) == 0
    error_message = "placement existing: no endpoint service, consumer endpoint, SG or rules"
  }
  assert {
    condition     = length(output.island_endpoint_dns_names) == 0 && output.island_endpoint_service_name == ""
    error_message = "placement existing: endpoint outputs are empty"
  }
}

run "island_endpoint_service_fronts_nlb_same_account" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
  }

  assert {
    condition     = aws_vpc_endpoint_service.island[0].acceptance_required == false
    error_message = "island: acceptance_required is false"
  }
  assert {
    condition     = toset(aws_vpc_endpoint_service.island[0].allowed_principals) == toset(["arn:aws:iam::123456789012:root"])
    error_message = "island: the only allowed principal is the root of this account"
  }
  assert {
    condition     = toset(aws_vpc_endpoint_service.island[0].network_load_balancer_arns) == toset(["arn:aws:elasticloadbalancing:us-example-1:123456789012:loadbalancer/net/example/0000000000000000"])
    error_message = "island: the service fronts the island NLB"
  }
}

run "island_consumer_endpoint_in_edge_subnets_with_scoped_sg" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
  }

  assert {
    condition     = aws_vpc_endpoint.island_consumer[0].vpc_endpoint_type == "Interface" && aws_vpc_endpoint.island_consumer[0].vpc_id == "vpc-0example"
    error_message = "island: an interface endpoint in the operator VPC"
  }
  assert {
    condition     = aws_vpc_endpoint.island_consumer[0].subnet_ids == toset(var.existing_edge_subnet_ids) && length(aws_vpc_endpoint.island_consumer[0].subnet_ids) == 2
    error_message = "island: endpoint subnet_ids equal existing_edge_subnet_ids, one per distinct AZ"
  }
  assert {
    condition     = aws_vpc_endpoint.island_consumer[0].service_name == "com.amazonaws.vpce.us-example-1.vpce-svc-0example"
    error_message = "island: the endpoint consumes the island endpoint service"
  }
  assert {
    condition     = aws_security_group.island_consumer_endpoint[0].vpc_id == "vpc-0example"
    error_message = "island: the endpoint SG is in the operator VPC"
  }
  assert {
    condition     = toset(keys(aws_vpc_security_group_ingress_rule.island_consumer_endpoint_https)) == toset(var.ingress_cidrs)
    error_message = "island: one 443 ingress rule per ingress_cidrs entry, nothing else"
  }
  assert {
    condition     = aws_vpc_endpoint.island_consumer[0].security_group_ids == toset(["sg-example-island-consumer"])
    error_message = "island: the endpoint uses exactly the island consumer endpoint SG"
  }
  assert {
    condition     = alltrue([for k, r in aws_vpc_security_group_ingress_rule.island_consumer_endpoint_https : r.cidr_ipv4 == k])
    error_message = "island: each endpoint SG rule admits the CIDR it is keyed by"
  }
  assert {
    condition     = alltrue([for r in aws_vpc_security_group_ingress_rule.island_consumer_endpoint_https : r.from_port == 443 && r.to_port == 443 && r.ip_protocol == "tcp"])
    error_message = "island: endpoint SG rules are TCP 443"
  }
}

run "island_endpoint_dns_names_are_output" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
  }

  assert {
    condition     = length(output.island_endpoint_dns_names) == 2 && output.island_endpoint_dns_names[0] == "vpce-0example-a.vpce-svc-0example.us-example-1.vpce.example.com"
    error_message = "island: endpoint DNS names are exposed"
  }
  assert {
    condition     = output.island_endpoint_service_name == "com.amazonaws.vpce.us-example-1.vpce-svc-0example"
    error_message = "island: endpoint service name is exposed"
  }
}
