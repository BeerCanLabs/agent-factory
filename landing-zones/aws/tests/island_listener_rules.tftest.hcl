# S13: island listener rules for the ui, auth and api hostnames, the fixed 404 default action for every other host, and
# certificate coverage of the three hostnames. Plan-only, mocked providers, example values only.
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
  ui_hostname                      = "app.internal.example"
  auth_hostname                    = "auth.internal.example"
  console_image                    = "123456789012.dkr.ecr.us-example-1.amazonaws.com/console:example"
  api_hostname                     = "api.internal.example"
  existing_vpc_service_placement   = "island"
  island_egress                    = "own_nat"
  egress_mode                      = "nat"
  existing_vpc_id                  = "vpc-0example"
  existing_edge_subnet_ids         = ["subnet-0e1", "subnet-0e2"]
  existing_service_subnet_ids      = []
  existing_service_route_table_ids = []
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
  target = data.aws_subnet.existing_edge[0]
  values = { availability_zone = "us-example-1a", cidr_block = "10.0.20.0/24" }
}
override_data {
  target = data.aws_subnet.existing_edge[1]
  values = { availability_zone = "us-example-1b", cidr_block = "10.0.21.0/24" }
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

override_resource {
  target          = aws_lb_target_group.console[0]
  override_during = plan
  values          = { arn = "arn:aws:elasticloadbalancing:us-example-1:123456789012:targetgroup/console/0example" }
}
override_resource {
  target          = aws_lb_target_group.control[0]
  override_during = plan
  values          = { arn = "arn:aws:elasticloadbalancing:us-example-1:123456789012:targetgroup/control/0example" }
}

run "island_rules_route_three_hostnames_to_console" {
  command = plan

  assert {
    condition     = toset(flatten([for k, r in aws_lb_listener_rule.front_door : [for c in r.condition : flatten([for h in c.host_header : tolist(h.values)])]])) == toset(["app.internal.example", "auth.internal.example", "api.internal.example"])
    error_message = "island: rules exist for the ui, auth and api hostnames"
  }
  assert {
    condition     = alltrue([for k, r in aws_lb_listener_rule.front_door : r.action[0].type == "forward" && endswith(r.action[0].target_group_arn, "targetgroup/console/0example")])
    error_message = "island: the ui, auth and api hostnames forward to the console target group"
  }
  assert {
    condition     = aws_lb_target_group.control[0].vpc_id == "vpc-island0" && aws_lb_target_group.console[0].vpc_id == "vpc-island0"
    error_message = "island: the control and console target groups are in the island VPC where their targets run"
  }
  assert {
    condition     = contains(flatten([for c in aws_lb_listener_rule.api_hooks[0].condition : [for h in c.host_header : h.values]]), "api.internal.example") && endswith(aws_lb_listener_rule.api_hooks[0].action[0].target_group_arn, "targetgroup/control/0example")
    error_message = "island: webhook paths on the api host forward to the control plane target group"
  }
}

run "island_garrison_target_group_is_in_island_vpc" {
  command = plan

  variables {
    enable_garrison   = true
    garrison_image    = "123456789012.dkr.ecr.us-example-1.amazonaws.com/garrison:example"
    garrison_hostname = "garrison.internal.example"
  }

  assert {
    condition     = aws_lb_target_group.garrison[0].vpc_id == "vpc-island0"
    error_message = "island: the garrison target group is in the island VPC where its targets run"
  }
}

run "island_default_action_is_fixed_404" {
  command = plan

  assert {
    condition     = length(aws_lb_listener.https[0].default_action) == 1 && aws_lb_listener.https[0].default_action[0].type == "fixed-response"
    error_message = "island: the listener's only default action is a fixed response"
  }
  assert {
    condition     = aws_lb_listener.https[0].default_action[0].fixed_response[0].status_code == "404"
    error_message = "island: any other host gets a 404"
  }
}

run "island_404_even_if_control_plane_fallthrough_requested" {
  command = plan

  variables {
    unmatched_host_action = "control_plane"
  }

  assert {
    condition     = aws_lb_listener.https[0].default_action[0].type == "fixed-response" && aws_lb_listener.https[0].default_action[0].fixed_response[0].status_code == "404"
    error_message = "island: unmatched_host_action cannot turn the 404 into a forward"
  }
}

run "island_certificate_covers_hostnames_wildcard" {
  command = plan

  variables {
    certificate_domains = ["*.internal.example"]
  }

  assert {
    condition     = local.island_certificate_covers_hosts
    error_message = "island: a one-label wildcard covers the three hostnames"
  }
}

run "island_certificate_covers_hostnames_exact" {
  command = plan

  variables {
    certificate_domains = ["app.internal.example", "auth.internal.example", "api.internal.example"]
  }

  assert {
    condition     = local.island_certificate_covers_hosts
    error_message = "island: exact names cover the three hostnames"
  }
}

run "island_certificate_missing_a_hostname_fails" {
  command = plan

  variables {
    certificate_domains = ["auth.internal.example", "api.internal.example"]
  }

  expect_failures = [aws_lb_listener.https[0]]
}

run "island_certificate_wildcard_does_not_cover_deeper_name" {
  command = plan

  variables {
    ui_hostname         = "app.deep.internal.example"
    certificate_domains = ["*.internal.example"]
  }

  expect_failures = [aws_lb_listener.https[0]]
}
