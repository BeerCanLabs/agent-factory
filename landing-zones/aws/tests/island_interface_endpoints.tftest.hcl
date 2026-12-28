# S17: interface endpoints for the island service subnets (placement island; agents reach them via ep_from_vpc), baseline kept for existing.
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
  target          = aws_subnet.agents[0]
  override_during = plan
  values          = { id = "subnet-agents0" }
}
override_resource {
  target          = aws_subnet.agents[1]
  override_during = plan
  values          = { id = "subnet-agents1" }
}
override_resource {
  target          = aws_subnet.island_service[0]
  override_during = plan
  values          = { id = "subnet-isvc0" }
}
override_resource {
  target          = aws_subnet.island_service[1]
  override_during = plan
  values          = { id = "subnet-isvc1" }
}

# AC1: island placement plans exactly the E0-final set, in the island service subnets (agents reach them via ep_from_vpc), with the SG covering both.
run "island_endpoint_set_is_e0_final" {
  command = plan

  variables {
    existing_vpc_service_placement   = "island"
    island_egress                    = "own_nat"
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
  }

  assert {
    condition     = toset(keys(aws_vpc_endpoint.interface)) == toset(["ecr.api", "ecr.dkr", "logs", "ecs", "sts", "secretsmanager", "ec2", "iam", "codebuild", "events", "sqs", "ce"])
    error_message = "island interface endpoints are the E0-final set plus iam, codebuild, events, sqs, ce (X1208); no monitoring or ssm"
  }
  assert {
    condition     = aws_vpc_endpoint.interface["iam"].service_name == "com.amazonaws.iam" && aws_vpc_endpoint.interface["sqs"].service_name == "com.amazonaws.us-east-1.sqs"
    error_message = "iam uses the global service name; every other service is regional"
  }
  assert {
    condition     = alltrue([for k, e in aws_vpc_endpoint.interface : e.private_dns_enabled && e.vpc_endpoint_type == "Interface" && e.vpc_id == "vpc-island0"])
    error_message = "every island interface endpoint is private-DNS enabled and in the island VPC"
  }
  assert {
    condition     = alltrue([for k, e in aws_vpc_endpoint.interface : toset(e.subnet_ids) == toset(["subnet-isvc0", "subnet-isvc1"])])
    error_message = "island interface endpoints sit in the island service subnets only"
  }
  assert {
    condition     = alltrue([for k, e in aws_vpc_endpoint.interface : length(e.subnet_ids) == var.az_count && length(toset(e.subnet_ids)) == var.az_count])
    error_message = "each AZ appears exactly once per endpoint (AWS rejects two subnets in one AZ: DuplicateSubnetsInSameZone)"
  }
  assert {
    condition     = aws_security_group.endpoints.vpc_id == "vpc-island0" && alltrue([for k, e in aws_vpc_endpoint.interface : length(e.security_group_ids) == 1])
    error_message = "all island endpoints carry the one endpoints security group, in the island VPC"
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.ep_from_island_service) == 2 && aws_vpc_security_group_ingress_rule.rules["ep_from_vpc"].cidr_ipv4 == "10.99.0.0/16"
    error_message = "the endpoints SG admits 443 from the island VPC and from each island service subnet"
  }
  assert {
    condition     = [for r in aws_vpc_security_group_ingress_rule.ep_from_island_service : r.cidr_ipv4] == ["10.99.0.0/24", "10.99.1.0/24"]
    error_message = "the island service rules cover 10.99.0.0/24 and 10.99.1.0/24"
  }
  assert {
    condition     = alltrue([for r in aws_vpc_security_group_ingress_rule.ep_from_island_service : r.from_port == 443 && r.to_port == 443 && r.ip_protocol == "tcp"])
    error_message = "the island service rules are TCP 443 only"
  }
}

# AC2: placement existing keeps today's reduced set, subnets and SG rules.
run "existing_endpoint_set_and_sg_are_baseline" {
  command = plan

  assert {
    condition     = toset(keys(aws_vpc_endpoint.interface)) == toset(["ecr.api", "ecr.dkr", "logs", "secretsmanager"])
    error_message = "placement existing keeps ecr.api, ecr.dkr and logs"
  }
  assert {
    condition     = alltrue([for k, e in aws_vpc_endpoint.interface : toset(e.subnet_ids) == toset(["subnet-agents0", "subnet-agents1"])])
    error_message = "placement existing keeps the endpoints in the agent subnets only"
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.ep_from_island_service) == 0 && aws_vpc_security_group_ingress_rule.rules["ep_from_vpc"].cidr_ipv4 == "10.99.0.0/16" && aws_vpc_security_group_ingress_rule.rules["ep_from_vpc"].from_port == 443
    error_message = "placement existing adds no service subnet rule and keeps the ep_from_vpc rule"
  }
}

run "existing_endpoint_set_adds_secretsmanager_with_secrets" {
  command = plan

  variables {
    agents = {
      keyed = { image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/keyed:example", secrets = ["EXAMPLE_TOKEN"] }
    }
  }

  assert {
    condition     = toset(keys(aws_vpc_endpoint.interface)) == toset(["ecr.api", "ecr.dkr", "logs", "secretsmanager"])
    error_message = "placement existing still adds secretsmanager only when an agent defines secrets"
  }
}
