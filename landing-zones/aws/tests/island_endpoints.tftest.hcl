# Island endpoints and agent launch wiring (existing-VPC mode and default). Plan-only, mocked providers, example values only.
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
  target          = aws_route_table.agents
  override_during = plan
  values          = { id = "rtb-agents0" }
}
override_resource {
  target          = aws_s3_bucket.mind
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-mind" }
}

run "mode_endpoint_set_is_fixed_without_secrets" {
  command = plan

  assert {
    condition     = toset(keys(aws_vpc_endpoint.interface)) == toset(["ecr.api", "ecr.dkr", "logs"])
    error_message = "island interface endpoints are exactly ecr.api, ecr.dkr and logs when no agent defines secrets"
  }
  assert {
    condition     = alltrue([for k, e in aws_vpc_endpoint.interface : e.private_dns_enabled && e.vpc_endpoint_type == "Interface" && e.vpc_id == "vpc-island0"])
    error_message = "every interface endpoint is private-DNS enabled and in the island VPC"
  }
  assert {
    condition     = alltrue([for k, e in aws_vpc_endpoint.interface : toset(e.subnet_ids) == toset(["subnet-agents0", "subnet-agents1"])])
    error_message = "interface endpoints sit in the island agent subnets"
  }
}

run "mode_endpoint_set_adds_secretsmanager_when_secrets_defined" {
  command = plan

  variables {
    agents = {
      plain = { image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/plain:example" }
      keyed = { image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/keyed:example", secrets = ["EXAMPLE_TOKEN"] }
    }
  }

  assert {
    condition     = toset(keys(aws_vpc_endpoint.interface)) == toset(["ecr.api", "ecr.dkr", "logs", "secretsmanager"])
    error_message = "secretsmanager is present when any agent defines secrets"
  }
  assert {
    condition     = aws_vpc_endpoint.interface["secretsmanager"].private_dns_enabled
    error_message = "secretsmanager endpoint has private DNS enabled"
  }
}

run "mode_launch_wiring_resolves_to_island" {
  command = plan

  # The control-plane task definition JSON is not known at plan time under the mocked provider, so the values it reads
  # are pinned instead: FACTORY_ECS_SUBNETS = join(",", local.agents_subnet_ids), FACTORY_ECS_SECURITY_GROUPS =
  # aws_security_group.agents.id, FACTORY_ECS_ASSIGN_PUBLIC_IP = "false".
  assert {
    condition     = join(",", local.agents_subnet_ids) == "subnet-agents0,subnet-agents1"
    error_message = "FACTORY_ECS_SUBNETS resolves to the island agent subnets"
  }
  assert {
    condition     = alltrue([for s in aws_subnet.agents : s.vpc_id == "vpc-island0"]) && aws_security_group.agents.vpc_id == "vpc-island0"
    error_message = "agent subnets and the agents security group are in the island VPC"
  }
  assert {
    condition     = alltrue([for s in aws_subnet.agents : !coalesce(s.map_public_ip_on_launch, false)])
    error_message = "agent subnets do not assign public IPs on launch"
  }
}

run "mode_s3_endpoint_on_agent_route_table" {
  command = plan

  assert {
    condition     = aws_vpc_endpoint.s3.vpc_endpoint_type != "Interface" && aws_vpc_endpoint.s3.vpc_id == "vpc-island0" && aws_vpc_endpoint.s3.route_table_ids == toset(["rtb-agents0"])
    error_message = "s3 endpoint is a route-table endpoint in the island on the agent route table"
  }
  assert {
    condition     = toset([for s in data.aws_iam_policy_document.s3_endpoint.statement : s.sid]) == toset(["AgentMindOnly", "EcrImageLayers"])
    error_message = "mode: statements are the mind bucket and the ECR layer bucket"
  }
  assert {
    condition     = toset({ for s in data.aws_iam_policy_document.s3_endpoint.statement : s.sid => s }["AgentMindOnly"].resources) == toset([aws_s3_bucket.mind.arn, "${aws_s3_bucket.mind.arn}/*"])
    error_message = "mode: mind statement covers the mind bucket and its objects"
  }
  assert {
    condition     = toset({ for s in data.aws_iam_policy_document.s3_endpoint.statement : s.sid => s }["EcrImageLayers"].resources) == toset(["arn:aws:s3:::prod-${var.aws_region}-starport-layer-bucket/*"])
    error_message = "mode: ECR layer statement covers the regional layer bucket"
  }
  assert {
    condition     = [for c in { for s in data.aws_iam_policy_document.s3_endpoint.statement : s.sid => s }["AgentMindOnly"].condition : "${c.test}|${c.variable}|${join(",", c.values)}"] == ["StringEquals|aws:PrincipalAccount|${var.account_id}"]
    error_message = "mode: mind statement is locked to this account"
  }
}

run "default_s3_endpoint_policy_matches" {
  command = plan

  variables {
    existing_vpc_preview             = false
    existing_vpc_id                  = null
    existing_edge_subnet_ids         = []
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    island_vpc_cidr                  = null
  }

  assert {
    condition     = toset([for s in data.aws_iam_policy_document.s3_endpoint.statement : s.sid]) == toset(["AgentMindOnly", "EcrImageLayers"])
    error_message = "default: statements are the mind bucket and the ECR layer bucket"
  }
  assert {
    condition     = toset({ for s in data.aws_iam_policy_document.s3_endpoint.statement : s.sid => s }["AgentMindOnly"].resources) == toset([aws_s3_bucket.mind.arn, "${aws_s3_bucket.mind.arn}/*"])
    error_message = "default: mind statement covers the mind bucket and its objects"
  }
  assert {
    condition     = toset({ for s in data.aws_iam_policy_document.s3_endpoint.statement : s.sid => s }["EcrImageLayers"].resources) == toset(["arn:aws:s3:::prod-${var.aws_region}-starport-layer-bucket/*"])
    error_message = "default: ECR layer statement covers the regional layer bucket"
  }
  assert {
    condition     = [for c in { for s in data.aws_iam_policy_document.s3_endpoint.statement : s.sid => s }["AgentMindOnly"].condition : "${c.test}|${c.variable}|${join(",", c.values)}"] == ["StringEquals|aws:PrincipalAccount|${var.account_id}"]
    error_message = "default: mind statement is locked to this account"
  }
  assert {
    condition     = aws_vpc_endpoint.s3.route_table_ids == toset(["rtb-agents0"])
    error_message = "default: s3 endpoint is on the agent route table"
  }
}

# The literal FACTORY_ECS_* env entries in ecs.tf are pinned by packages/conformance (private-network.test.ts); this run
# pins the default-mode endpoint set and the agents tier the env values read.
run "default_endpoints_and_agent_tier_unchanged" {
  command = plan

  variables {
    existing_vpc_preview             = false
    existing_vpc_id                  = null
    existing_edge_subnet_ids         = []
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    island_vpc_cidr                  = null
  }

  assert {
    condition     = toset(keys(aws_vpc_endpoint.interface)) == toset(["ecr.api", "ecr.dkr", "secretsmanager", "logs", "bedrock-runtime", "sts", "ecs", "ssm", "monitoring"])
    error_message = "default mode keeps all nine interface endpoints, with or without agent secrets"
  }
  assert {
    condition     = join(",", local.agents_subnet_ids) == "subnet-agents0,subnet-agents1" && alltrue([for s in aws_subnet.agents : s.vpc_id == "vpc-factory0"]) && aws_security_group.agents.vpc_id == "vpc-factory0"
    error_message = "default mode agent subnets and security group stay in the factory VPC"
  }
}

run "default_endpoints_unchanged_with_agent_secrets" {
  command = plan

  variables {
    existing_vpc_preview             = false
    existing_vpc_id                  = null
    existing_edge_subnet_ids         = []
    existing_service_subnet_ids      = []
    existing_service_route_table_ids = []
    island_vpc_cidr                  = null
    agents = {
      keyed = { image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/keyed:example", secrets = ["EXAMPLE_TOKEN"] }
    }
  }

  assert {
    condition     = toset(keys(aws_vpc_endpoint.interface)) == toset(["ecr.api", "ecr.dkr", "secretsmanager", "logs", "bedrock-runtime", "sts", "ecs", "ssm", "monitoring"])
    error_message = "default mode keeps all nine interface endpoints when an agent defines secrets"
  }
}
