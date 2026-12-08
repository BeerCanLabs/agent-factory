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
}

resource "random_id" "suffix" {
  byte_length = 4
}

locals {
  name                   = "factory-${var.environment}"
  azs                    = slice(data.aws_availability_zones.available.names, 0, 2)
  images_ready           = var.control_plane_image != "" && var.gatekeeper_ingress_image != "" && var.gatekeeper_egress_image != ""
  ns                     = "factory.internal"
  cp_url                 = "http://control-plane.${local.ns}:8088"
  gatekeeper_egress_url  = "http://gatekeeper-egress.${local.ns}:8081"
  gatekeeper_ingress_url = "http://gatekeeper-ingress.${local.ns}:8090"
  secret_arn             = "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}"
  agent_images           = { for id, a in var.agents : id => a.image if a.image != "" }
  front_door_hosts       = distinct(compact(concat([var.auth_hostname, var.api_hostname], var.extra_public_hostnames)))
  # The control plane rejects any other Host (internal names, IPs and localhost are always accepted).
  allowed_hosts    = local.front_door_hosts
  garrison_on      = var.enable_garrison && var.garrison_image != ""
  garrison_enabled = local.garrison_on && var.garrison_hostname != ""
}
