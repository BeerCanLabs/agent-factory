# ---- existing-VPC mode: inspect the VPC and reject unsafe inputs --------------------------------------------------
# All count 0 unless existing_vpc_id is set, so default-mode plans read nothing and are unchanged.
data "aws_vpc" "existing" {
  count = var.existing_vpc_id == null ? 0 : 1
  id    = var.existing_vpc_id
}

# existing_service_* inputs are read only when the services run in the existing VPC (placement existing). Under island
# placement both lists may be empty and nothing is read.
data "aws_route_table" "existing_service" {
  count          = local.service_in_existing_vpc ? length(var.existing_service_route_table_ids) : 0
  route_table_id = var.existing_service_route_table_ids[count.index]
}

data "aws_subnet" "existing_edge" {
  count = var.existing_vpc_id == null ? 0 : length(var.existing_edge_subnet_ids)
  id    = var.existing_edge_subnet_ids[count.index]
}

data "aws_subnet" "existing_service" {
  count = local.service_in_existing_vpc ? length(var.existing_service_subnet_ids) : 0
  id    = var.existing_service_subnet_ids[count.index]
}

# Island egress option B (operator_nat): the operator's egress subnets and their route tables. Count 0 otherwise.
data "aws_subnet" "existing_egress" {
  count = var.existing_vpc_service_placement == "island" && var.island_egress == "operator_nat" ? length(var.existing_egress_subnet_ids) : 0
  id    = var.existing_egress_subnet_ids[count.index]
}

data "aws_route_table" "existing_egress" {
  count          = var.existing_vpc_service_placement == "island" && var.island_egress == "operator_nat" ? length(var.existing_egress_route_table_ids) : 0
  route_table_id = var.existing_egress_route_table_ids[count.index]
}

locals {
  # True only for island placement with island_egress = operator_nat (option B).
  island_option_b = var.existing_vpc_service_placement == "island" && var.island_egress == "operator_nat"

  # True only in existing-VPC mode with placement existing: the one case that reads existing_service_* inputs.
  service_in_existing_vpc = var.existing_vpc_id != null && var.existing_vpc_service_placement == "existing"

  existing_vpc_cidrs = var.existing_vpc_id == null ? [] : concat(
    [data.aws_vpc.existing[0].cidr_block],
    [for a in data.aws_vpc.existing[0].cidr_block_associations : a.cidr_block],
  )
  # Default route of each listed service table: the 0.0.0.0/0 entries only.
  existing_service_default_routes = [
    for rt in data.aws_route_table.existing_service : [for r in rt.routes : r if r.cidr_block == "0.0.0.0/0"]
  ]
}

# One resource per check so a failure names the rule that broke.
resource "terraform_data" "existing_vpc_cidr_check" {
  # island_vpc_cidr unset is not this check's concern (its own validation covers the format).
  count = var.existing_vpc_id == null || var.island_vpc_cidr == null ? 0 : 1
  lifecycle {
    precondition {
      # Two CIDRs overlap iff they share the same network at the shorter of the two prefix lengths.
      condition = !anytrue([
        for c in local.existing_vpc_cidrs :
        cidrhost("${split("/", c)[0]}/${min(tonumber(split("/", c)[1]), tonumber(split("/", var.island_vpc_cidr)[1]))}", 0) == cidrhost("${split("/", var.island_vpc_cidr)[0]}/${min(tonumber(split("/", c)[1]), tonumber(split("/", var.island_vpc_cidr)[1]))}", 0)
      ])
      error_message = "island_vpc_cidr overlaps the existing VPC's primary or secondary CIDRs; choose a /16 that does not."
    }
  }
}

resource "terraform_data" "existing_vpc_dns_check" {
  count = var.existing_vpc_id == null ? 0 : 1
  lifecycle {
    precondition {
      condition     = data.aws_vpc.existing[0].enable_dns_support && data.aws_vpc.existing[0].enable_dns_hostnames
      error_message = "The existing VPC must have DNS support and DNS hostnames enabled."
    }
  }
}

# Intent: each service subnet needs a default route to a NAT gateway, transit gateway, firewall endpoint or NAT instance
# (anything but an internet gateway). A route to an IGW would make the service tier public.
resource "terraform_data" "existing_vpc_route_check" {
  count = local.service_in_existing_vpc ? 1 : 0
  lifecycle {
    precondition {
      condition = alltrue([
        for routes in local.existing_service_default_routes :
        length(routes) > 0 && alltrue([for r in routes : !startswith(r.gateway_id == null ? "" : r.gateway_id, "igw-")])
      ])
      error_message = "Every existing_service_route_table_ids entry needs a 0.0.0.0/0 route whose target is not an internet gateway (use a NAT gateway, transit gateway, firewall endpoint or NAT instance)."
    }
    precondition {
      condition = !anytrue([
        for rt in data.aws_route_table.existing_service : anytrue([for a in rt.associations : a.main])
      ])
      error_message = "existing_service_route_table_ids must not include the VPC main route table; use a dedicated table."
    }
  }
}

resource "terraform_data" "existing_vpc_az_check" {
  count = var.existing_vpc_id == null ? 0 : 1
  lifecycle {
    precondition {
      condition = (
        length(distinct(data.aws_subnet.existing_edge[*].availability_zone)) == length(data.aws_subnet.existing_edge) &&
        length(distinct(data.aws_subnet.existing_service[*].availability_zone)) == length(data.aws_subnet.existing_service)
      )
      error_message = "The edge subnets must be in distinct AZs, and the service subnets must be in distinct AZs."
    }
  }
}

# S5: under island placement the edge subnets must cover exactly the island AZs (same set, same count), so endpoint coverage is never silently single-AZ.
resource "terraform_data" "island_edge_az_check" {
  count = var.existing_vpc_id != null && var.existing_vpc_service_placement == "island" ? 1 : 0
  lifecycle {
    precondition {
      condition = (
        length(data.aws_subnet.existing_edge) == length(local.azs) &&
        length(distinct(data.aws_subnet.existing_edge[*].availability_zone)) == length(local.azs) &&
        toset(data.aws_subnet.existing_edge[*].availability_zone) == toset(local.azs)
      )
      error_message = "The edge subnets must be in distinct AZs that exactly match the island AZs (${join(", ", local.azs)}), one subnet per AZ."
    }
  }
}

resource "terraform_data" "island_egress_az_check" {
  count = length(data.aws_subnet.existing_egress) == 0 ? 0 : 1
  lifecycle {
    precondition {
      condition     = length(distinct(data.aws_subnet.existing_egress[*].availability_zone)) == length(data.aws_subnet.existing_egress)
      error_message = "The existing_egress_subnet_ids must be in distinct AZs."
    }
  }
}

# Option B: the operator's egress route tables must not be the VPC main table and must not send 0.0.0.0/0 to an internet
# IGW (that would make the egress tier a public route for the island). Applies to the egress tables only.
resource "terraform_data" "island_egress_route_check" {
  count = local.island_option_b ? 1 : 0
  lifecycle {
    precondition {
      condition = alltrue([
        for rt in data.aws_route_table.existing_egress :
        alltrue([for r in rt.routes : r.cidr_block != "0.0.0.0/0" || !startswith(r.gateway_id == null ? "" : r.gateway_id, "igw-")])
      ])
      error_message = "Every existing_egress_route_table_ids entry must not have a 0.0.0.0/0 route to an internet gateway (use a NAT gateway, transit gateway, firewall endpoint or NAT instance)."
    }
    precondition {
      condition = !anytrue([
        for rt in data.aws_route_table.existing_egress : anytrue([for a in rt.associations : a.main])
      ])
      error_message = "existing_egress_route_table_ids must not include the VPC main route table; use a dedicated table."
    }
  }
}
