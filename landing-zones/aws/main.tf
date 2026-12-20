terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
  }
  # Partial config: scripts/aws-deploy.sh passes bucket/key/region from the bootstrap stack.
  backend "s3" {}
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = { owner = "beercanlabs", system = "agent-factory", environment = var.environment }
  }
}

data "aws_availability_zones" "available" {
  state = "available"
  lifecycle {
    # Fails the plan with a readable message before the slice in local.azs would error on a short list.
    postcondition {
      condition     = length(self.names) >= (var.existing_vpc_id == null && (var.enable_public_alb || var.existing_vpc_service_placement == "island") && var.az_count < 2 ? 2 : var.az_count)
      error_message = "This region reports ${length(self.names)} available availability zone(s), fewer than az_count = ${var.az_count}. Lower az_count or deploy to a region with enough zones."
    }
  }
}

resource "random_id" "suffix" {
  byte_length = 4
}

locals {
  name                   = "factory-${var.environment}"
  azs                    = slice(data.aws_availability_zones.available.names, 0, var.az_count)
  images_ready           = var.control_plane_image != "" && var.gatekeeper_ingress_image != "" && var.gatekeeper_egress_image != ""
  ns                     = "factory.internal"
  cp_url                 = "http://control-plane.${local.ns}:8088"
  gatekeeper_egress_url  = "http://gatekeeper-egress.${local.ns}:8081"
  gatekeeper_ingress_url = "http://gatekeeper-ingress.${local.ns}:8090"
  secret_arn             = "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}"
  # #939: the first-run setup code (account admins only) and its digest record (the control plane reads this one).
  # Secrets Manager ARNs always end in '-' plus 6 random characters after the name, so '-??????' matches exactly the
  # secret named factory/<env>/SETUP_CODE and nothing else (the same form as provider_secret_arns in iam.tf).
  setup_code_arn        = "${local.secret_arn}/SETUP_CODE-??????"
  setup_code_digest_arn = "${local.secret_arn}/SETUP_CODE_DIGEST-??????"
  agent_images          = { for id, a in var.agents : id => a.image if a.image != "" }
  front_door_hosts      = distinct(compact(concat([var.auth_hostname, var.api_hostname, var.ui_hostname], var.extra_public_hostnames)))
  # The control plane rejects any other Host (internal names, IPs and localhost are always accepted).
  allowed_hosts = distinct(concat(local.front_door_hosts, var.control_plane_hostnames))
  # Listener-rule priorities for the front door and the control-plane hosts: the next free ones from
  # var.front_door_priority, never a reserved one (rules this landing zone does not manage) or a fixed one (20, 25).
  managed_fixed_priorities = [20, 25]
  free_rule_priorities = [for p in range(var.front_door_priority, var.front_door_priority + 60) : p
  if !contains(concat(var.reserved_listener_priorities, local.managed_fixed_priorities), p)]
  front_door_chunks    = chunklist(local.front_door_hosts, 5)
  control_plane_chunks = chunklist(var.control_plane_hostnames, 5)
  garrison_on          = var.enable_garrison && var.garrison_image != ""
  garrison_enabled     = local.garrison_on && var.garrison_hostname != ""
  # Island placement always keeps its internal ALB. Elsewhere the public ALB follows enable_public_alb (default true).
  alb_enabled = var.enable_public_alb || var.existing_vpc_service_placement == "island"
  # Factory-managed VPC, endpoints off: Interface endpoints are omitted; Gateway endpoints stay.
  interface_endpoints_on = var.existing_vpc_id != null || var.vpc_endpoints_mode == "all"
  # AWS Application Load Balancers need subnets in at least two Availability Zones. A new 1-AZ install with the
  # public ALB still gets a second edge subnet for that requirement; service, agents and EFS stay at az_count.
  alb_ha_edge = var.existing_vpc_id == null && local.alb_enabled && var.az_count < 2
}
