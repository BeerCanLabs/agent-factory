# S18: S3 and DynamoDB gateway endpoints for the island service tier. Plan-only, mocked providers, example values only.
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
  target          = aws_s3_bucket.mind
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-mind" }
}
override_resource {
  target          = aws_s3_bucket.ledger_worm
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-ledger_worm" }
}
override_resource {
  target          = aws_s3_bucket.config
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-config" }
}
override_resource {
  target          = aws_s3_bucket.skill_packages
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-skill_packages" }
}
override_resource {
  target          = aws_s3_bucket.data_exports
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-data_exports" }
}
override_resource {
  target          = aws_route_table.island_service[0]
  override_during = plan
  values          = { id = "rtb-island-service0" }
}
override_resource {
  target          = aws_route_table.agents
  override_during = plan
  values          = { id = "rtb-agents0" }
}

# AC1: island placement attaches s3_services and dynamodb to the island service table, with the stated policy.
run "island_service_endpoints" {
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
    condition     = length(aws_vpc_endpoint.s3_services) == 1 && length(aws_vpc_endpoint.dynamodb) == 1
    error_message = "one S3 and one DynamoDB endpoint for the island service tier"
  }
  assert {
    condition     = aws_vpc_endpoint.s3_services[0].route_table_ids == toset(["rtb-island-service0"]) && aws_vpc_endpoint.dynamodb[0].route_table_ids == toset(["rtb-island-service0"])
    error_message = "both endpoints attach to the island service route table only"
  }
  assert {
    condition     = aws_vpc_endpoint.s3_services[0].vpc_id == "vpc-island0" && aws_vpc_endpoint.dynamodb[0].vpc_id == "vpc-island0"
    error_message = "both endpoints are in the island VPC"
  }
  assert {
    condition     = length(data.aws_iam_policy_document.s3_services_endpoint) == 1
    error_message = "the services S3 endpoint policy document exists in island mode"
  }
  assert {
    condition     = toset([for s in data.aws_iam_policy_document.s3_services_endpoint[0].statement : s.sid]) == toset(["ServiceBucketsOnly", "EcrImageLayers"])
    error_message = "the policy has exactly the ServiceBucketsOnly and EcrImageLayers statements"
  }
  assert {
    condition = toset({ for s in data.aws_iam_policy_document.s3_services_endpoint[0].statement : s.sid => s }["ServiceBucketsOnly"].resources) == toset([
      "arn:aws:s3:::example-mind", "arn:aws:s3:::example-mind/*",
      "arn:aws:s3:::example-ledger_worm", "arn:aws:s3:::example-ledger_worm/*",
      "arn:aws:s3:::example-config", "arn:aws:s3:::example-config/*",
      "arn:aws:s3:::example-skill_packages", "arn:aws:s3:::example-skill_packages/*",
      "arn:aws:s3:::example-data_exports", "arn:aws:s3:::example-data_exports/*",
    ])
    error_message = "the services endpoint policy names exactly the five service buckets"
  }
  assert {
    condition     = toset({ for s in data.aws_iam_policy_document.s3_services_endpoint[0].statement : s.sid => s }["ServiceBucketsOnly"].actions) == toset(["s3:GetObject", "s3:PutObject", "s3:PutObjectRetention", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListBucket"])
    error_message = "ServiceBucketsOnly allows exactly the object and list actions"
  }
  assert {
    condition     = [for c in { for s in data.aws_iam_policy_document.s3_services_endpoint[0].statement : s.sid => s }["ServiceBucketsOnly"].condition : "${c.test}|${c.variable}|${join(",", c.values)}"] == ["StringEquals|aws:PrincipalAccount|${var.account_id}"]
    error_message = "ServiceBucketsOnly is locked to this account"
  }
  assert {
    condition     = toset({ for s in data.aws_iam_policy_document.s3_services_endpoint[0].statement : s.sid => s }["EcrImageLayers"].resources) == toset(["arn:aws:s3:::prod-${var.aws_region}-starport-layer-bucket/*"]) && toset({ for s in data.aws_iam_policy_document.s3_services_endpoint[0].statement : s.sid => s }["EcrImageLayers"].actions) == toset(["s3:GetObject"])
    error_message = "the only other allowed object is read of the ECR layer bucket"
  }
}

# AC2: the agents endpoint stays mind-bucket-only on the agents table.
run "island_agents_endpoint_unchanged" {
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
    condition     = aws_vpc_endpoint.s3.route_table_ids == toset(["rtb-agents0"])
    error_message = "the agents S3 endpoint stays on the agents table"
  }
  assert {
    condition     = toset(data.aws_iam_policy_document.s3_endpoint.statement[0].resources) == toset(["arn:aws:s3:::example-mind", "arn:aws:s3:::example-mind/*"])
    error_message = "the agents endpoint policy names only the mind bucket"
  }
}

# Placement existing: the operator's VPC has its own endpoints, so none are created.
run "existing_placement_creates_no_service_endpoints" {
  command = plan

  variables {
    egress_mode                      = "nat"
    existing_vpc_id                  = "vpc-0example"
    existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
    existing_service_subnet_ids      = ["subnet-0s1", "subnet-0s2"]
    existing_service_route_table_ids = ["rtb-0s1", "rtb-0s2"]
    island_vpc_cidr                  = "10.99.0.0/16"
    existing_vpc_service_placement   = "existing"
  }

  assert {
    condition     = length(aws_vpc_endpoint.s3_services) == 0 && length(aws_vpc_endpoint.dynamodb) == 0
    error_message = "no service endpoints under placement existing"
  }
}

# Default mode: the services S3 endpoint has no policy document (the no-op default), so its policy argument is null.
run "default_mode_services_endpoint_has_no_policy" {
  command = plan

  variables {
    egress_mode = "nat"
  }

  assert {
    condition     = length(data.aws_iam_policy_document.s3_services_endpoint) == 0 && length(aws_vpc_endpoint.s3_services) == 1
    error_message = "default mode keeps the services S3 endpoint with no policy document"
  }
}
