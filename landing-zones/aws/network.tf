# Three tiers (private network, egress_mode in egress.tf).
#   edge subnets (public):     the ALB and the egress point only (dual-homed gatekeeper-egress host eth1 + EIP, or NAT).
#   service subnets (private): control plane, gatekeeper-egress tasks, gatekeeper-ingress, console. No public IPs; the
#                              default route is the egress point, or none.
#   agent subnets (private):  agent tasks only. NO NAT, NO IGW route. Their reachable set is the
#                             control plane, the gatekeeper-egress, and the AWS endpoints needed to start a task
#                             (ECR, S3 layers + mind, Secrets Manager, Logs). Only the S3 endpoint's policy is
#                             locked to this account today; the interface endpoints allow any principal (GAP-264).
# Existing-VPC mode (existing_vpc_id set) does not create the factory VPC, its internet gateway, edge or service
# subnets, route tables, or the service-tier gateway endpoints: the operator's VPC and subnets are used instead. The
# moved blocks below map each now-counted resource's old address to [0], so default mode plans no change.
moved {
  from = aws_vpc.factory
  to   = aws_vpc.factory[0]
}

resource "aws_vpc" "factory" {
  count                = var.existing_vpc_id == null ? 1 : 0
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true
  tags                 = { Name = local.name }
}

# Per-tier network handles. Today every tier resolves to the single factory VPC and its factory subnets, so resolved
# values are identical to the direct references they replace. Everything else in this file reads these locals.
locals {
  # Existing-VPC mode: the edge and service tiers are the operator's VPC and subnets (S1 locals select them).
  edge_vpc_id    = var.existing_vpc_id == null ? aws_vpc.factory[0].id : var.existing_vpc_id
  # Service tier by placement: default mode the factory VPC, placement existing the operator's VPC, placement island the
  # island VPC, in the island service subnets (S11).
  service_vpc_id = var.existing_vpc_id == null ? aws_vpc.factory[0].id : var.existing_vpc_service_placement == "island" ? aws_vpc.island[0].id : var.existing_vpc_id
  # Existing-VPC mode: agents move to the island VPC. The island is count 1 only there, so default mode still resolves
  # to the factory VPC (plans unchanged), and nothing agent-tier references aws_vpc.factory in the mode.
  agents_vpc_id = var.existing_vpc_id == null ? aws_vpc.factory[0].id : aws_vpc.island[0].id

  edge_vpc_cidr    = var.existing_vpc_id == null ? aws_vpc.factory[0].cidr_block : data.aws_vpc.existing[0].cidr_block
  service_vpc_cidr = var.existing_vpc_id == null ? aws_vpc.factory[0].cidr_block : var.existing_vpc_service_placement == "island" ? aws_vpc.island[0].cidr_block : data.aws_vpc.existing[0].cidr_block
  agents_vpc_cidr = var.existing_vpc_id == null ? aws_vpc.factory[0].cidr_block : aws_vpc.island[0].cidr_block

  # Agents and services share one VPC (default mode and island placement), so security groups can reference each other.
  # Placement existing puts them across the peering, where CIDR rules are used by design (one rule shape for both sides, no peer-group references).
  agents_same_vpc_as_services = var.existing_vpc_id == null || var.existing_vpc_service_placement == "island"

  edge_subnet_ids    = var.existing_vpc_id == null ? concat(aws_subnet.edge[*].id, aws_subnet.edge_alb_ha[*].id) : var.existing_edge_subnet_ids
  service_subnet_ids = var.existing_vpc_id == null ? aws_subnet.service[*].id : var.existing_vpc_service_placement == "island" ? local.island_service_subnet_ids : var.existing_service_subnet_ids
  agents_subnet_ids  = aws_subnet.agents[*].id
  # Option B (operator_nat) egress subnets are the operator's; every other mode and placement has none.
  egress_subnet_ids = var.existing_vpc_service_placement == "island" && var.island_egress == "operator_nat" ? var.existing_egress_subnet_ids : []

  edge_subnet_cidrs    = var.existing_vpc_id == null ? concat(aws_subnet.edge[*].cidr_block, aws_subnet.edge_alb_ha[*].cidr_block) : data.aws_subnet.existing_edge[*].cidr_block
  # Island placement: the island service subnets.
  service_subnet_cidrs = var.existing_vpc_id == null ? aws_subnet.service[*].cidr_block : var.existing_vpc_service_placement == "island" ? local.island_service_subnet_cidrs : data.aws_subnet.existing_service[*].cidr_block
  agents_subnet_cidrs  = aws_subnet.agents[*].cidr_block

  # Every CIDR of the VPC holding the service tier (primary and secondary associations in existing-VPC mode).
  # Only associations in state "associated" count. Default mode is the single factory CIDR, so its rule keys and plans are unchanged.
  # Island placement: the service tier is the island VPC, which has only its single CIDR (no secondary associations).
  service_vpc_cidrs = var.existing_vpc_id == null || var.existing_vpc_service_placement == "island" ? [local.service_vpc_cidr] : distinct(concat(
    [data.aws_vpc.existing[0].cidr_block],
    [for a in data.aws_vpc.existing[0].cidr_block_associations : a.cidr_block if a.state == "associated"],
  ))
}

# Island VPC (existing-VPC mode only): holds the agents. No TGW is ever attached to it. Under option B (operator_nat) it has
# no IGW or NAT either, and its only way out is the peering connection below, to the existing VPC's service subnets. Under
# option A (own_nat) no peering is planned; its egress is its own IGW and NAT, in the public and egress-task tiers below.
resource "aws_vpc" "island" {
  count                = var.existing_vpc_id == null ? 0 : 1
  cidr_block           = var.island_vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true
  tags                 = { Name = "${local.name}-island" }
}

# Same account and region, so the request is accepted in place. No peering DNS options: agents resolve the factory's
# private names through the hosted-zone association, not through peering DNS resolution.
resource "aws_vpc_peering_connection" "island" {
  count       = var.existing_vpc_id == null || local.island_own_nat ? 0 : 1
  vpc_id      = aws_vpc.island[0].id
  peer_vpc_id = var.existing_vpc_id
  auto_accept = true
  tags        = { Name = "${local.name}-island" }
}

locals {
  # Option B (operator_nat) only: the CIDRs of the operator's egress subnets. Empty otherwise (the data source has count 0).
  island_egress_subnet_cidrs = data.aws_subnet.existing_egress[*].cidr_block

  # The island's only routes: one per existing service subnet CIDR (placement existing) or per egress subnet CIDR (option B,
  # island placement), via the peering. Empty in default mode. Never 0.0.0.0/0, in any mode or tier (E6, GAP-480).
  # Every field of the provider's route object is listed.
  agents_peering_routes = var.existing_vpc_id == null ? [] : [
    for c in concat(data.aws_subnet.existing_service[*].cidr_block, local.island_egress_subnet_cidrs) : {
      cidr_block                 = c
      vpc_peering_connection_id  = aws_vpc_peering_connection.island[0].id
      ipv6_cidr_block            = null
      carrier_gateway_id         = null
      core_network_arn           = null
      destination_prefix_list_id = null
      egress_only_gateway_id     = null
      gateway_id                 = null
      local_gateway_id           = null
      nat_gateway_id             = null
      network_interface_id       = null
      transit_gateway_id         = null
      vpc_endpoint_id            = null
    }
  ]
}

# Return path (existing-VPC mode only): each operator service route table gets one route back to the island CIDR via the
# peering, so replies from the service tier reach the agents. distinct() keeps one route per unique table even if the
# operator lists a table twice. Only the listed tables are touched; no other route or table is edited.
resource "aws_route" "service_to_island" {
  for_each                  = !local.service_in_existing_vpc ? toset([]) : toset(distinct(var.existing_service_route_table_ids))
  route_table_id            = each.value
  destination_cidr_block    = var.island_vpc_cidr
  vpc_peering_connection_id = aws_vpc_peering_connection.island[0].id
}

# Option B return path: each operator egress route table gets one route back to the island CIDR via the peering, so replies
# from the operator's NAT reach the island. Count-gated on option B (existing_egress_route_table_ids is empty otherwise).
# Only the listed tables are touched.
resource "aws_route" "island_egress_return" {
  for_each                  = local.island_option_b ? toset(distinct(var.existing_egress_route_table_ids)) : toset([])
  route_table_id            = each.value
  destination_cidr_block    = var.island_vpc_cidr
  vpc_peering_connection_id = aws_vpc_peering_connection.island[0].id
}

moved {
  from = aws_internet_gateway.factory
  to   = aws_internet_gateway.factory[0]
}

resource "aws_internet_gateway" "factory" {
  count  = var.existing_vpc_id == null ? 1 : 0
  vpc_id = local.edge_vpc_id
}

moved {
  from = aws_subnet.service
  to   = aws_subnet.service[0]
}

resource "aws_subnet" "service" {
  count                   = var.existing_vpc_id == null ? var.az_count : 0
  vpc_id                  = local.service_vpc_id
  cidr_block              = cidrsubnet(local.service_vpc_cidr, 8, count.index)
  availability_zone       = local.azs[count.index]
  map_public_ip_on_launch = false
  tags                    = { Name = "${local.name}-service-${count.index}" }
}

resource "aws_subnet" "agents" {
  count             = var.az_count
  vpc_id            = local.agents_vpc_id
  cidr_block        = cidrsubnet(local.agents_vpc_cidr, 8, 10 + count.index)
  availability_zone = local.azs[count.index]
  tags              = { Name = "${local.name}-agents-${count.index}" }
}

# Edge subnets (public): only the load balancer and the egress point (the dual-homed gatekeeper-egress host's second
# interface, or the opt-in NAT gateway) live here. No service task ever gets an interface or a public IP in them.
moved {
  from = aws_subnet.edge
  to   = aws_subnet.edge[0]
}

resource "aws_subnet" "edge" {
  count                   = var.existing_vpc_id == null ? var.az_count : 0
  vpc_id                  = local.edge_vpc_id
  cidr_block              = cidrsubnet(local.edge_vpc_cidr, 8, 20 + count.index)
  availability_zone       = local.azs[count.index]
  map_public_ip_on_launch = false
  tags                    = { Name = "${local.name}-edge-${count.index}" }
}

# 1-AZ install with a public ALB: AWS requires the load balancer in two AZs. This extra edge subnet is ALB-only.
resource "aws_subnet" "edge_alb_ha" {
  count                   = local.alb_ha_edge ? 1 : 0
  vpc_id                  = local.edge_vpc_id
  cidr_block              = cidrsubnet(local.edge_vpc_cidr, 8, 21)
  availability_zone       = data.aws_availability_zones.available.names[1]
  map_public_ip_on_launch = false
  tags                    = { Name = "${local.name}-edge-alb-ha" }
}

# The table that used to serve the service subnets (IGW default route) is now the edge table; the service subnets move
# to service_private below, so no service has an internet route of its own.
moved {
  from = aws_route_table.service
  to   = aws_route_table.edge
}

moved {
  from = aws_route_table.edge
  to   = aws_route_table.edge[0]
}

resource "aws_route_table" "edge" {
  count  = var.existing_vpc_id == null ? 1 : 0
  vpc_id = local.edge_vpc_id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.factory[0].id
  }
  tags = { Name = "${local.name}-edge" }
}

moved {
  from = aws_route_table_association.edge
  to   = aws_route_table_association.edge[0]
}

resource "aws_route_table_association" "edge" {
  count          = var.existing_vpc_id == null ? var.az_count : 0
  subnet_id      = local.edge_subnet_ids[count.index]
  route_table_id = aws_route_table.edge[0].id
}

resource "aws_route_table_association" "edge_alb_ha" {
  count          = local.alb_ha_edge ? 1 : 0
  subnet_id      = local.edge_subnet_ids[var.az_count]
  route_table_id = aws_route_table.edge[0].id
}

# Private service subnets. The default route is its own resource (aws_route.service_default_dual_homed / _nat in egress.tf,
# and none at all when egress_mode = none). Do NOT set `route = []` here: an inline route list and separate aws_route
# resources fight over the same table. The apply after a clean one saw the default route as drift, removed it, and the
# next apply put it back, so the private services lost all egress on every other apply (found in the 2026-12-08 rehearsal
# install; installer `factory status` reports a missing default route as a failure).
resource "aws_route_table" "service_private" {
  count  = var.existing_vpc_id != null ? 0 : var.egress_mode == "nat" ? var.az_count : 1
  vpc_id = local.service_vpc_id
  tags   = { Name = count.index == 0 ? "${local.name}-service-private" : "${local.name}-service-private-${count.index}" }
}

# The table used to be a single unindexed resource. nat mode now has one table per AZ (each with its own NAT); dual_homed
# and none keep exactly one. Existing installs keep their table as index 0, so there is no plan diff.
moved {
  from = aws_route_table.service_private
  to   = aws_route_table.service_private[0]
}

moved {
  from = aws_route_table_association.service
  to   = aws_route_table_association.service[0]
}

resource "aws_route_table_association" "service" {
  count          = var.existing_vpc_id == null ? var.az_count : 0
  subnet_id      = local.service_subnet_ids[count.index]
  route_table_id = aws_route_table.service_private[var.egress_mode == "nat" ? count.index : 0].id
  # Safe cutover: the service subnets switch tables only once the new table already has its default route (the egress
  # point) and its S3/DynamoDB gateway endpoints, so nothing in them is ever without egress.
  depends_on = [aws_route.service_default_nat, aws_route.service_default_dual_homed, aws_vpc_endpoint.s3_services, aws_vpc_endpoint.dynamodb]
}

# E6: assigning the `route` list (not blocks) makes Terraform authoritative for this table's routes. Without it, a
# `route` block deleted from the config is left behind in AWS: the IGW default route that 6f61937 added (applied
# 2026-09-20) and 85e4ac3 deleted from the code stayed live until this change. With `route = []`, every apply removes
# any default, NAT or other route added here by hand. In default mode the list is empty (`[]`); in existing-VPC mode
# it holds only the peering routes, declared inline because a separate aws_route on a table whose routes are
# assigned flaps. The provider ignores the `local` route and S3 endpoint routes (the S3 endpoint below adds its own
# route through `route_table_ids`), so those stay.
resource "aws_route_table" "agents" {
  vpc_id = local.agents_vpc_id
  route  = local.agents_peering_routes
  tags   = { Name = "${local.name}-agents-no-egress" }
  # Upgrade order (GAP-480): the endpoints a task needs to start exist before an older install's default route goes.
  depends_on = [aws_vpc_endpoint.interface]
}

resource "aws_route_table_association" "agents" {
  count          = var.az_count
  subnet_id      = local.agents_subnet_ids[count.index]
  route_table_id = aws_route_table.agents.id
}

# Island tiers (placement island only). The agent tier is aws_subnet.agents above (already on the island VPC, one per AZ,
# in the no-egress agents table). The front-door (NLB and ALB) and service tiers are added here, one subnet per AZ each.
# Neither table has a default route: `route = []` makes the inline list authoritative (and empty), and no aws_route targets
# either table. Option A's public and egress-task tiers (which do route out) are declared after the tier handles below.
resource "aws_subnet" "island_front_door" {
  count             = var.existing_vpc_service_placement == "island" ? var.az_count : 0
  vpc_id            = aws_vpc.island[0].id
  cidr_block        = cidrsubnet(aws_vpc.island[0].cidr_block, 8, 30 + count.index)
  availability_zone = local.azs[count.index]
  tags              = { Name = "${local.name}-island-front-door-${count.index}" }
}

resource "aws_subnet" "island_service" {
  count             = var.existing_vpc_service_placement == "island" ? var.az_count : 0
  vpc_id            = aws_vpc.island[0].id
  cidr_block        = cidrsubnet(aws_vpc.island[0].cidr_block, 8, count.index)
  availability_zone = local.azs[count.index]
  tags              = { Name = "${local.name}-island-service-${count.index}" }
}

# Option A (island_egress = own_nat) only: the public egress tier (IGW default route, hosts the NAT gateways) and the
# egress-task tier (default route to its AZ's NAT, in egress.tf). These are the island's only internet routes.
locals {
  island_own_nat = var.existing_vpc_service_placement == "island" && var.island_egress == "own_nat"
}

resource "aws_subnet" "island_public" {
  count             = local.island_own_nat ? var.az_count : 0
  vpc_id            = aws_vpc.island[0].id
  cidr_block        = cidrsubnet(aws_vpc.island[0].cidr_block, 8, 40 + count.index)
  availability_zone = local.azs[count.index]
  tags              = { Name = "${local.name}-island-public-${count.index}" }
}

resource "aws_subnet" "island_egress_task" {
  count             = local.island_own_nat ? var.az_count : 0
  vpc_id            = aws_vpc.island[0].id
  cidr_block        = cidrsubnet(aws_vpc.island[0].cidr_block, 8, 50 + count.index)
  availability_zone = local.azs[count.index]
  tags              = { Name = "${local.name}-island-egress-task-${count.index}" }
}

# Island tier handles: the only place the island subnets are referenced; every other file and resource reads these locals.
locals {
  island_front_door_subnet_ids   = aws_subnet.island_front_door[*].id
  island_front_door_subnet_cidrs = aws_subnet.island_front_door[*].cidr_block
  island_service_subnet_ids      = aws_subnet.island_service[*].id
  island_service_subnet_cidrs    = aws_subnet.island_service[*].cidr_block
  island_public_subnet_ids       = aws_subnet.island_public[*].id
  island_egress_task_subnet_ids  = aws_subnet.island_egress_task[*].id

  # gatekeeper-egress runs in the egress-task subnets under option A (the only island tier with a NAT route) and in the
  # operator's egress subnets under option B; every other mode and placement keeps it in the service tier.
  gatekeeper_egress_subnet_ids = local.island_own_nat ? local.island_egress_task_subnet_ids : local.island_option_b ? local.egress_subnet_ids : local.service_subnet_ids
  # Under option B its security group is in the operator VPC with those subnets (an SG cannot be in another VPC than its ENIs).
  gatekeeper_egress_vpc_id = local.island_option_b ? var.existing_vpc_id : local.service_vpc_id
}

resource "aws_route_table" "island_front_door" {
  count  = var.existing_vpc_service_placement == "island" ? 1 : 0
  vpc_id = aws_vpc.island[0].id
  route  = []
  tags   = { Name = "${local.name}-island-front-door-no-egress" }
}

resource "aws_route_table" "island_service" {
  count  = var.existing_vpc_service_placement == "island" ? 1 : 0
  vpc_id = aws_vpc.island[0].id
  # Option B (operator_nat): the control plane reaches gatekeeper-egress (8081) in the operator's egress subnets over the
  # peering, so this table carries the same per-egress-subnet peering routes as the agents table. Empty under option A and
  # whenever there is no peering (the list is empty). Never 0.0.0.0/0.
  route = local.agents_peering_routes
  tags  = { Name = "${local.name}-island-service-no-egress" }
}

# Only internet gateway on the island, and only under option A. Its one route is on the public egress table.
resource "aws_internet_gateway" "island" {
  count  = local.island_own_nat ? 1 : 0
  vpc_id = aws_vpc.island[0].id
  tags   = { Name = "${local.name}-island" }
}

resource "aws_route_table" "island_public" {
  count  = local.island_own_nat ? 1 : 0
  vpc_id = aws_vpc.island[0].id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.island[0].id
  }
  tags = { Name = "${local.name}-island-public" }
}

# One table per AZ (each has its own NAT). The default route is a separate aws_route in egress.tf; no inline routes here.
resource "aws_route_table" "island_egress_task" {
  count  = local.island_own_nat ? var.az_count : 0
  vpc_id = aws_vpc.island[0].id
  tags   = { Name = "${local.name}-island-egress-task-${count.index}" }
}

resource "aws_route_table_association" "island_public" {
  count          = local.island_own_nat ? var.az_count : 0
  subnet_id      = local.island_public_subnet_ids[count.index]
  route_table_id = aws_route_table.island_public[0].id
}

resource "aws_route_table_association" "island_egress_task" {
  count          = local.island_own_nat ? var.az_count : 0
  subnet_id      = local.island_egress_task_subnet_ids[count.index]
  route_table_id = aws_route_table.island_egress_task[count.index].id
  depends_on     = [aws_route.island_egress_default]
}

resource "aws_route_table_association" "island_front_door" {
  count          = var.existing_vpc_service_placement == "island" ? var.az_count : 0
  subnet_id      = local.island_front_door_subnet_ids[count.index]
  route_table_id = aws_route_table.island_front_door[0].id
}

resource "aws_route_table_association" "island_service" {
  count          = var.existing_vpc_service_placement == "island" ? var.az_count : 0
  subnet_id      = local.island_service_subnet_ids[count.index]
  route_table_id = aws_route_table.island_service[0].id
}

# ---- security groups -----------------------------------------------------------------------

resource "aws_security_group" "alb" {
  name = "${local.name}-alb"
  # Island placement: the ALB sits in the island front-door subnets, so its SG is in the island VPC.
  vpc_id = var.existing_vpc_service_placement == "island" ? aws_vpc.island[0].id : local.edge_vpc_id
}

resource "aws_security_group" "control_plane" {
  name   = "${local.name}-control-plane"
  vpc_id = local.service_vpc_id
}

# P3 (GAP-481): the console and Garrison have their own groups, with only the ports each uses.
resource "aws_security_group" "console" {
  name   = "${local.name}-console"
  vpc_id = local.service_vpc_id
}

resource "aws_security_group" "garrison" {
  count  = local.garrison_on ? 1 : 0
  name   = "${local.name}-garrison"
  vpc_id = local.service_vpc_id
}

resource "aws_security_group" "gatekeeper_egress" {
  name   = "${local.name}-gatekeeper-egress"
  vpc_id = local.gatekeeper_egress_vpc_id
}

resource "aws_security_group" "gatekeeper_ingress" {
  name   = "${local.name}-gatekeeper-ingress"
  vpc_id = local.service_vpc_id
}

# E1/E6: the agents' egress is declared inline, so Terraform owns the group's whole egress list. Any rule added by
# hand (as the all-protocol 0.0.0.0/0 rule added with the AWS CLI on 2026-09-25 was) is revoked by the next apply.
# Agents reach only the control plane, the gatekeeper-egress, the VPC interface endpoints (their policies are not yet
# account-locked, GAP-264), S3 through its VPC endpoint (account-locked), the VPC resolver, and the ECS task
# metadata/credentials address. Nothing else, and never the internet.
resource "aws_security_group" "agents" {
  name   = "${local.name}-agents"
  vpc_id = local.agents_vpc_id
  # Under option B the 8081 egress references the gatekeeper-egress group in the operator VPC, which resolves only once the
  # peering exists. Count-gated resource, so an empty list in every other mode (no new dependency there).
  # The endpoints exist before an older install's open 443 rule is replaced (GAP-480), so agents keep starting.
  depends_on = [aws_vpc_peering_connection.island, aws_vpc_endpoint.interface]

  egress {
    protocol        = "tcp"
    from_port       = 8088
    to_port         = 8088
    security_groups = local.agents_same_vpc_as_services ? [aws_security_group.control_plane.id] : []
    # Placement existing: the control plane is across the peering; CIDR rules to the service subnets are the deliberate choice.
    cidr_blocks = local.agents_same_vpc_as_services ? [] : local.service_subnet_cidrs
    description = ""
  }
  egress {
    protocol        = "tcp"
    from_port       = 8081
    to_port         = 8081
    security_groups = local.agents_same_vpc_as_services ? [aws_security_group.gatekeeper_egress.id] : []
    cidr_blocks     = local.agents_same_vpc_as_services ? [] : local.service_subnet_cidrs
    description     = ""
  }
  # One block for both 443 destinations (the interface endpoints and S3 through the gateway endpoint), because
  # the provider stores rules that share a protocol and port range as one element; two blocks would make the
  # first apply revoke and re-add them.
  egress {
    protocol        = "tcp"
    from_port       = 443
    to_port         = 443
    security_groups = [aws_security_group.endpoints.id]
    prefix_list_ids = [aws_vpc_endpoint.s3.prefix_list_id]
    description     = ""
  }
  egress {
    protocol    = "udp"
    from_port   = 53
    to_port     = 53
    cidr_blocks = ["${cidrhost(local.agents_vpc_cidr, 2)}/32"]
    description = ""
  }
  # DNS falls back to TCP when a UDP answer is truncated. Only the VPC resolver.
  egress {
    protocol    = "tcp"
    from_port   = 53
    to_port     = 53
    cidr_blocks = ["${cidrhost(local.agents_vpc_cidr, 2)}/32"]
    description = "VPC resolver, TCP fallback"
  }
  # ECS task metadata and IAM task role credentials (link-local, never routed off the host).
  egress {
    protocol    = "tcp"
    from_port   = 80
    to_port     = 80
    cidr_blocks = ["169.254.170.2/32"]
    description = "ECS task metadata and IAM credentials endpoint"
  }
}

resource "aws_security_group" "endpoints" {
  name   = "${local.name}-endpoints"
  vpc_id = local.agents_vpc_id
}

resource "aws_security_group" "efs" {
  name   = "${local.name}-efs"
  vpc_id = local.service_vpc_id
}

locals {
  # [sg, port, source sg or "agents_vpc", description]. Under placement existing the agents are across the peering, so their
  # sources are the island CIDR, not a group reference. Under island placement (and default mode) the agents share the
  # services' VPC, so cp_from_ag and gw_from_ag reference the agents security group, except gw_from_ag and cp_from_gw under
  # option B (operator_nat), which are removed here and replaced by the CIDR rules below (the gatekeeper-egress is in the operator VPC). Load balancer ingress is in alb.tf (§6.12 A1).
  # AWS stores one rule per destination SG, protocol, ports and source. When the public ALB is omitted, the Cloudflare
  # tunnel sidecar and gatekeeper-ingress wake/handoff share that 8088 path, so they are one rule (cp_from_dm).
  ingress = merge({
    cp_from_console = [aws_security_group.control_plane.id, 8088, aws_security_group.console.id, "factory API from console"]
    }, !local.garrison_on ? {} : merge({
      cp_from_garrison      = [aws_security_group.control_plane.id, 8088, aws_security_group.garrison[0].id, "factory API from Garrison"]
      garrison_from_console = [aws_security_group.garrison[0].id, 3000, aws_security_group.console.id, "Garrison from console"]
      }, local.alb_enabled ? {
      garrison_from_alb = [aws_security_group.garrison[0].id, 3000, aws_security_group.alb.id, "Garrison via ALB"]
    } : {}), local.alb_enabled ? {
    cp_from_alb       = [aws_security_group.control_plane.id, 8088, aws_security_group.alb.id, "API via ALB"]
    cp_probe_alb      = [aws_security_group.control_plane.id, 8089, aws_security_group.alb.id, "S16 private health probe"]
    console_from_alb  = [aws_security_group.console.id, 3000, aws_security_group.alb.id, "console via ALB"]
    console_probe_alb = [aws_security_group.console.id, 3001, aws_security_group.alb.id, "console private health probe"]
    } : {}, var.enable_cloudflare_tunnel ? {
    console_from_tunnel = [aws_security_group.console.id, 3000, aws_security_group.gatekeeper_ingress.id, "console via Cloudflare tunnel sidecar"]
    } : {}, {
    cp_from_cp        = [aws_security_group.control_plane.id, 8088, aws_security_group.control_plane.id, "control plane from itself"]
    cp_from_ag        = [aws_security_group.control_plane.id, 8088, local.agents_same_vpc_as_services ? aws_security_group.agents.id : "agents_vpc", "run input/result/heartbeat"]
    cp_from_dm        = [aws_security_group.control_plane.id, 8088, aws_security_group.gatekeeper_ingress.id, local.alb_enabled ? "gatekeeper-ingress wake/handoff" : "API via Cloudflare tunnel sidecar; gatekeeper-ingress wake/handoff"]
    dm_from_cp        = [aws_security_group.gatekeeper_ingress.id, 8090, aws_security_group.control_plane.id, "presence"]
    efs_from_cp       = [aws_security_group.efs.id, 2049, aws_security_group.control_plane.id, "ledger volume"]
    ep_from_vpc       = [aws_security_group.endpoints.id, 443, "agents_vpc", "AWS APIs via endpoints"]
    }, local.island_option_b ? {} : {
    cp_from_gw = [aws_security_group.control_plane.id, 8088, aws_security_group.gatekeeper_egress.id, "gatekeeper-egress run context + ledger"]
    gw_from_ag = [aws_security_group.gatekeeper_egress.id, 8081, local.agents_same_vpc_as_services ? aws_security_group.agents.id : "agents_vpc", "agent egress"]
    gw_from_cp = [aws_security_group.gatekeeper_egress.id, 8081, aws_security_group.control_plane.id, "control plane model discovery"]
  })
}

resource "aws_vpc_security_group_ingress_rule" "rules" {
  for_each                     = local.ingress
  security_group_id            = each.value[0]
  ip_protocol                  = "tcp"
  from_port                    = each.value[1]
  to_port                      = each.value[1]
  referenced_security_group_id = each.value[2] == "agents_vpc" ? null : each.value[2]
  # The CIDR sources are the agents tier (the endpoints SG and, under placement existing only, cp_from_ag and gw_from_ag; island placement uses the agents SG reference, except gw_from_ag under option B, which has CIDR rules in gatekeeper_egress_cidr).
  cidr_ipv4   = each.value[2] == "agents_vpc" ? local.agents_vpc_cidr : null
  description = each.value[3]

  lifecycle {
    precondition {
      condition     = length(local.ingress) == length(distinct([for v in values(local.ingress) : "${v[0]}:${v[1]}:${v[2]}"]))
      error_message = "local.ingress defines the same destination security group, port, and source more than once. AWS rejects the second rule as a duplicate."
    }
  }
}

# Option B (operator_nat): gatekeeper-egress is in the operator VPC, and its 8081 ingress deliberately uses CIDR rules
# rather than peer security-group references, so the allowed sources are explicit island ranges. Each island source is a CIDR: the agent subnets and the island service subnets
# (control plane model discovery). Island CIDRs only; nothing else reaches 8081. The island control plane's matching
# egress is one 8081 rule per operator egress subnet CIDR. The agents' own egress list is inline and is not touched here.
locals {
  gw_8081_sources = local.island_option_b ? merge(
    { for i, c in local.agents_subnet_cidrs : "gw_from_ag_${i}" => [c, "agent egress"] },
    { for i, c in local.island_service_subnet_cidrs : "gw_from_cp_${i}" => [c, "control plane model discovery"] },
  ) : {}
  # Control plane 8088 from gatekeeper-egress: the operator egress subnet CIDRs under option B (cp_from_gw is dropped there).
  cp_8088_from_gw          = local.island_option_b ? { for i, c in local.island_egress_subnet_cidrs : "cp_from_gw_${i}" => c } : {}
  control_plane_to_gw_8081 = local.island_option_b ? { for i, c in local.island_egress_subnet_cidrs : "cp_to_gw_${i}" => c } : {}
}

resource "aws_vpc_security_group_ingress_rule" "gatekeeper_egress_cidr" {
  for_each          = local.gw_8081_sources
  security_group_id = aws_security_group.gatekeeper_egress.id
  ip_protocol       = "tcp"
  from_port         = 8081
  to_port           = 8081
  cidr_ipv4         = each.value[0]
  description       = each.value[1]
}

resource "aws_vpc_security_group_ingress_rule" "control_plane_from_gatekeeper_egress" {
  for_each          = local.cp_8088_from_gw
  security_group_id = aws_security_group.control_plane.id
  ip_protocol       = "tcp"
  from_port         = 8088
  to_port           = 8088
  cidr_ipv4         = each.value
  description       = "gatekeeper-egress run context + ledger"
}

resource "aws_vpc_security_group_egress_rule" "control_plane_to_gatekeeper_egress" {
  for_each          = local.control_plane_to_gw_8081
  security_group_id = aws_security_group.control_plane.id
  ip_protocol       = "tcp"
  from_port         = 8081
  to_port           = 8081
  cidr_ipv4         = each.value
  description       = "gatekeeper-egress in the operator egress subnets"
}

# Platform egress, tightened (private network). The ALB reaches only targets inside the VPC. The control plane,
# gatekeeper-egress and gatekeeper-ingress reach anything inside the VPC (each target's ingress names its source) and
# the internet only on 443 (and 80 for redirects/OCSP), through the egress point egress_mode declares (egress.tf).
# When enable_cloudflare_tunnel is on, gatekeeper-ingress also reaches Cloudflare Tunnel on TCP and UDP 7844.
# Keymaster reaches auth.x.ai / auth.openai.com, gatekeeper-egress the model and tool APIs, gatekeeper-ingress
# Discord and Buzz. Agents have no internet egress at all (E6).
# S19: under island placement the control plane gets no 443/80 rule to the internet. Its only way out is 8081 to the
# gatekeeper-egress (the SG rule below, or the CIDR rules under option B), which holds the feature-driven allowlist (iam.tf).
locals {
  service_egress = merge(
    # One rule per VPC CIDR. Index 0 keeps the original key, so default-mode addresses are unchanged; the others are keyed by CIDR so reordering does not churn rules.
    { for i, c in local.service_vpc_cidrs : i == 0 ? "alb_vpc" : "alb_vpc_${replace(replace(c, ".", "_"), "/", "_")}" => [aws_security_group.alb.id, "-1", null, c] },
    merge([for k, sg in { cp = aws_security_group.control_plane.id, gw = aws_security_group.gatekeeper_egress.id, dm = aws_security_group.gatekeeper_ingress.id } : merge({
      for i, c in local.service_vpc_cidrs : i == 0 ? "${k}_vpc" : "${k}_vpc_${replace(replace(c, ".", "_"), "/", "_")}" => [sg, "-1", null, c]
      }, k == "cp" && var.existing_vpc_service_placement == "island" ? {} : {
      "${k}_https" = [sg, "tcp", 443, "0.0.0.0/0"]
      "${k}_http"  = [sg, "tcp", 80, "0.0.0.0/0"]
    })]...),
    # cloudflared connects to Cloudflare on 7844 (QUIC/UDP and HTTP/2/TCP). Only the ingress sidecar needs this.
    var.enable_cloudflare_tunnel ? {
      dm_tunnel_tcp = [aws_security_group.gatekeeper_ingress.id, "tcp", 7844, "0.0.0.0/0"]
      dm_tunnel_udp = [aws_security_group.gatekeeper_ingress.id, "udp", 7844, "0.0.0.0/0"]
    } : {},
  )
}

# P3 (GAP-481): what the console and Garrison may reach. The factory API, each other's port, DNS, and what ECS needs to
# start the task and write its logs (ECR, S3 layers, CloudWatch Logs). Those have private endpoints wherever the services
# share the endpoints' VPC; under placement existing the services are in the operator's VPC, which has its own path (NAT
# or its own endpoints), so 443 is not narrowed there.
locals {
  web_groups = merge({ console = aws_security_group.console.id }, local.garrison_on ? { garrison = aws_security_group.garrison[0].id } : {})
  # [sg, protocol, from, to, destination sg or null, prefix list or null, cidr or null, description]
  web_egress = merge(
    merge([for k, sg in local.web_groups : merge(
      { "${k}_to_cp" = [sg, "tcp", 8088, 8088, aws_security_group.control_plane.id, null, null, "factory API"] },
      { for p in setproduct(["udp", "tcp"], local.service_vpc_cidrs) : "${k}_dns_${p[0]}_${replace(replace(p[1], ".", "_"), "/", "_")}" => [sg, p[0], 53, 53, null, null, p[1], "DNS inside the VPC"] },
      local.agents_same_vpc_as_services ? {
        "${k}_to_endpoints" = [sg, "tcp", 443, 443, aws_security_group.endpoints.id, null, null, "image pull and logs via endpoints"]
        "${k}_to_s3"        = [sg, "tcp", 443, 443, null, aws_vpc_endpoint.s3.prefix_list_id, null, "image layers via the S3 gateway endpoint"]
        } : {
        "${k}_to_https" = [sg, "tcp", 443, 443, null, null, "0.0.0.0/0", "image pull and logs through the operator's own egress"]
      },
    )]...),
    local.garrison_on ? { console_to_garrison = [aws_security_group.console.id, "tcp", 3000, 3000, aws_security_group.garrison[0].id, null, null, "Garrison"] } : {},
    local.addons_on ? { console_to_addons = [aws_security_group.console.id, "tcp", 1024, 65535, aws_security_group.addons[0].id, null, null, "add-on services"] } : {},
  )
}

resource "aws_vpc_security_group_egress_rule" "web" {
  for_each                     = local.web_egress
  security_group_id            = each.value[0]
  ip_protocol                  = each.value[1]
  from_port                    = each.value[2]
  to_port                      = each.value[3]
  referenced_security_group_id = each.value[4]
  prefix_list_id               = each.value[5]
  cidr_ipv4                    = each.value[6]
  description                  = each.value[7]
}

# S19: island placement without option B, the control plane reaches the gatekeeper-egress (same VPC) by security group
# reference on 8081. Option B uses the CIDR rules above (control_plane_to_gatekeeper_egress). Absent in default mode.
resource "aws_vpc_security_group_egress_rule" "control_plane_to_gatekeeper_egress_sg" {
  count                        = var.existing_vpc_service_placement == "island" && !local.island_option_b ? 1 : 0
  security_group_id            = aws_security_group.control_plane.id
  ip_protocol                  = "tcp"
  from_port                    = 8081
  to_port                      = 8081
  referenced_security_group_id = aws_security_group.gatekeeper_egress.id
  description                  = "gatekeeper-egress, the control plane's only egress path"
}

# S19: the control plane's 443 to the internet is gone under island placement, so S3 (ledger, config) and DynamoDB are
# reached through the island service gateway endpoints, by prefix list. Nothing else is added here; IAM, CodeBuild and the
# Keymaster/OIDC hosts are deferred to S20 (docs/island-privatelink-investigation.md). Absent in default mode.
resource "aws_vpc_security_group_egress_rule" "control_plane_to_s3_dynamodb" {
  for_each = var.existing_vpc_service_placement == "island" ? {
    s3       = aws_vpc_endpoint.s3_services[0].prefix_list_id
    dynamodb = aws_vpc_endpoint.dynamodb[0].prefix_list_id
  } : {}
  security_group_id = aws_security_group.control_plane.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  prefix_list_id    = each.value
  description       = "${each.key} gateway endpoint"
}

resource "aws_vpc_security_group_egress_rule" "service" {
  for_each          = local.service_egress
  security_group_id = each.value[0]
  ip_protocol       = each.value[1]
  from_port         = each.value[2]
  to_port           = each.value[2]
  cidr_ipv4         = each.value[3]
}

# rc.9 tunnel mode recorded the same AWS 8088 rule twice (`cp_from_dm` and `cp_from_tunnel`). A `removed` block
# cannot name one for_each instance, so the leftover address is moved to its own resource and then forgotten
# without deleting the live rule that `cp_from_dm` still manages.
moved {
  from = aws_vpc_security_group_ingress_rule.rules["cp_from_tunnel"]
  to   = aws_vpc_security_group_ingress_rule.cp_from_tunnel_retired
}

removed {
  from = aws_vpc_security_group_ingress_rule.cp_from_tunnel_retired
  lifecycle {
    destroy = false
  }
}

# The agents' egress rules used to be separate resources; they are now the inline `egress` blocks on
# aws_security_group.agents (same rules, same AWS objects). `destroy = false` drops them from state without revoking
# them, so the switch never interrupts a running agent; the inline list then owns them.
removed {
  from = aws_vpc_security_group_egress_rule.agents_to_cp
  lifecycle {
    destroy = false
  }
}

removed {
  from = aws_vpc_security_group_egress_rule.agents_to_gatekeeper_egress
  lifecycle {
    destroy = false
  }
}

removed {
  from = aws_vpc_security_group_egress_rule.agents_to_endpoints
  lifecycle {
    destroy = false
  }
}

removed {
  from = aws_vpc_security_group_egress_rule.agents_to_s3
  lifecycle {
    destroy = false
  }
}

removed {
  from = aws_vpc_security_group_egress_rule.agents_dns
  lifecycle {
    destroy = false
  }
}

removed {
  from = aws_vpc_security_group_egress_rule.agents_to_ecs_metadata
  lifecycle {
    destroy = false
  }
}

# ---- endpoints --------------------------------------------------------------------------------
# GAP-264 (open): despite its name, `endpoint_same_account` has no condition, so the interface endpoints accept any
# principal, including credentials from another account. Only the S3 endpoint below is locked to this account
# (aws:PrincipalAccount). Adding the condition here is the follow-up.

data "aws_iam_policy_document" "endpoint_same_account" {
  statement {
    effect    = "Allow"
    actions   = ["*"]
    resources = ["*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
  }
}

locals {
  # What an agent or add-on task needs to start, log and read its declared secrets. Every mode has at least these, because
  # agent subnets have no other path (E6). secretsmanager is always here: agents registered through the API may declare
  # secrets this module never sees.
  startup_endpoint_services = ["ecr.api", "ecr.dkr", "logs", "secretsmanager"]

  # Default (no existing VPC), vpc_endpoints_mode = all: the full historical set in the agents subnets (ECR, logs, secretsmanager,
  # bedrock-runtime, sts, ecs, ssm, monitoring); minimal: startup_endpoint_services only. Island placement (S17): the E0-final set from
  # island_interface_endpoint_services, one subnet per AZ from island_service. Existing placement: startup_endpoint_services.
  interface_endpoint_services = var.existing_vpc_id == null && var.vpc_endpoints_mode != "all" ? local.startup_endpoint_services : var.existing_vpc_id == null ? [
    "ecr.api", "ecr.dkr", "secretsmanager", "logs", "bedrock-runtime", "sts", "ecs", "ssm", "monitoring",
    ] : var.existing_vpc_service_placement == "island" ? local.island_interface_endpoint_services : local.startup_endpoint_services

  # Island placement (S17): the E0-final set from docs/island-privatelink-investigation.md. secretsmanager is
  # unconditional (the control plane needs it); ec2 is added for property-manager; monitoring and ssm are dropped.
  # X1208: iam (global service name, see the service_name rule below), codebuild, events, sqs and ce are endpoints too,
  # because the AWS SDK clients never use the egress tunnel and the island has no internet route.
  island_interface_endpoint_services = ["ecr.api", "ecr.dkr", "logs", "ecs", "sts", "secretsmanager", "ec2", "iam", "codebuild", "events", "sqs", "ce"]

  # One endpoint subnet per AZ: AWS rejects two subnets in the same AZ on one interface endpoint
  # (DuplicateSubnetsInSameZone), and aws_subnet.island_service[i] and aws_subnet.agents[i] share local.azs[i]. Under
  # island placement the endpoints therefore sit in the island service tier only. Agents still reach them because the
  # agents VPC is the island VPC and the ep_from_vpc rule admits it on 443. Every other placement keeps the agents tier.
  interface_endpoint_subnet_ids = var.existing_vpc_service_placement == "island" ? local.island_service_subnet_ids : local.agents_subnet_ids
}

# Island placement only: an explicit island-only rule admitting 443 from each island service subnet. ep_from_vpc already
# covers the island VPC today; this rule survives a later tightening of ep_from_vpc. It uses the same cidrsubnet as
# aws_subnet.island_service so no managed subnet is referenced here.
resource "aws_vpc_security_group_ingress_rule" "ep_from_island_service" {
  count             = var.existing_vpc_service_placement == "island" ? var.az_count : 0
  security_group_id = aws_security_group.endpoints.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = cidrsubnet(var.island_vpc_cidr, 8, count.index)
  description       = "AWS APIs via endpoints (island service subnet ${count.index})"
}

resource "aws_vpc_endpoint" "interface" {
  for_each            = toset(local.interface_endpoint_services)
  vpc_id              = local.agents_vpc_id
  service_name        = each.key == "iam" ? "com.amazonaws.iam" : "com.amazonaws.${var.aws_region}.${each.key}"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = local.interface_endpoint_subnet_ids
  security_group_ids  = [aws_security_group.endpoints.id]
  private_dns_enabled = true
  policy              = data.aws_iam_policy_document.endpoint_same_account.json
}

data "aws_iam_policy_document" "s3_endpoint" {
  statement {
    sid       = "AgentMindOnly"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListBucket"]
    resources = [aws_s3_bucket.mind.arn, "${aws_s3_bucket.mind.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:PrincipalAccount"
      values   = [var.account_id]
    }
  }
  statement {
    sid       = "EcrImageLayers"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["arn:aws:s3:::prod-${var.aws_region}-starport-layer-bucket/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
  }
}

resource "aws_vpc_endpoint" "s3" {
  vpc_id            = local.agents_vpc_id
  service_name      = "com.amazonaws.${var.aws_region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.agents.id]
  policy            = data.aws_iam_policy_document.s3_endpoint.json
}

# The private service subnets reach S3 and DynamoDB through gateway endpoints (free, no egress host needed). Their own
# endpoint, so the agents' S3 endpoint keeps its mind-bucket-only policy. Default mode attaches them to the service private
# tables; island placement attaches them to the island service table (its subnets have no other path to either service).
# Placement existing creates neither (the operator's VPC already has its own).
locals {
  service_endpoint_count        = var.existing_vpc_id == null || var.existing_vpc_service_placement == "island" ? 1 : 0
  service_endpoint_route_tables = var.existing_vpc_id == null ? aws_route_table.service_private[*].id : aws_route_table.island_service[*].id
}

# Island only: the services' S3 endpoint is limited to the buckets the service tier uses plus the ECR layer bucket. Default
# mode keeps its existing unrestricted endpoint policy (no policy argument) so that plan is unchanged.
data "aws_iam_policy_document" "s3_services_endpoint" {
  count = var.existing_vpc_service_placement == "island" ? 1 : 0
  statement {
    sid       = "ServiceBucketsOnly"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:PutObjectRetention", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListBucket"]
    resources = flatten([for b in [aws_s3_bucket.mind, aws_s3_bucket.ledger_worm, aws_s3_bucket.config, aws_s3_bucket.skill_packages, aws_s3_bucket.data_exports] : [b.arn, "${b.arn}/*"]])
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:PrincipalAccount"
      values   = [var.account_id]
    }
  }
  statement {
    sid       = "EcrImageLayers"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["arn:aws:s3:::prod-${var.aws_region}-starport-layer-bucket/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
  }
}

moved {
  from = aws_vpc_endpoint.s3_services
  to   = aws_vpc_endpoint.s3_services[0]
}

resource "aws_vpc_endpoint" "s3_services" {
  count             = local.service_endpoint_count
  vpc_id            = local.service_vpc_id
  service_name      = "com.amazonaws.${var.aws_region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = local.service_endpoint_route_tables
  policy            = var.existing_vpc_service_placement == "island" ? data.aws_iam_policy_document.s3_services_endpoint[0].json : null
  tags              = { Name = "${local.name}-s3-services" }
}

moved {
  from = aws_vpc_endpoint.dynamodb
  to   = aws_vpc_endpoint.dynamodb[0]
}

resource "aws_vpc_endpoint" "dynamodb" {
  count             = local.service_endpoint_count
  vpc_id            = local.service_vpc_id
  service_name      = "com.amazonaws.${var.aws_region}.dynamodb"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = local.service_endpoint_route_tables
  tags              = { Name = "${local.name}-dynamodb" }
}

# ---- service discovery ----------------------------------------------------------------------

resource "aws_service_discovery_private_dns_namespace" "factory" {
  name = local.ns
  # Island placement (S14): the zone lives in the island VPC, where the services and agents run; the edge VPC is associated with it
  # (aws_route53_zone_association.edge) so edge-side callers resolve the factory's private names too.
  # Otherwise it lives in the edge VPC (the factory VPC in default mode, the existing VPC under placement existing).
  vpc = var.existing_vpc_id != null && var.existing_vpc_service_placement == "island" ? aws_vpc.island[0].id : local.edge_vpc_id
}

# Placement existing only: the namespace zone is created in the existing (edge) VPC, so the island VPC is associated with it
# for the agents to resolve the factory's private names. Gated off under island placement (zone already in the island VPC).
# depends_on orders the association after both ends exist.
resource "aws_route53_zone_association" "island" {
  count      = var.existing_vpc_id != null && var.existing_vpc_service_placement == "existing" ? 1 : 0
  zone_id    = aws_service_discovery_private_dns_namespace.factory.hosted_zone
  vpc_id     = aws_vpc.island[0].id
  depends_on = [aws_service_discovery_private_dns_namespace.factory, aws_vpc.island]
}

# Island placement: the namespace zone lives in the island VPC, but the gatekeeper tasks run in the existing (edge) VPC and
# must resolve the control plane by its private name (catalog, policy and ledger calls). Associate the edge VPC with the zone.
resource "aws_route53_zone_association" "edge" {
  count      = var.existing_vpc_id != null && var.existing_vpc_service_placement == "island" ? 1 : 0
  zone_id    = aws_service_discovery_private_dns_namespace.factory.hosted_zone
  vpc_id     = local.edge_vpc_id
  depends_on = [aws_service_discovery_private_dns_namespace.factory]
}

resource "aws_service_discovery_service" "svc" {
  for_each = toset(["control-plane", "gatekeeper-egress", "gatekeeper-ingress", "garrison", "console"])
  name     = each.key
  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.factory.id
    routing_policy = "MULTIVALUE"
    dns_records {
      type = "A"
      ttl  = 10
    }
  }
  health_check_custom_config {
    failure_threshold = 1
  }
}


# Safe cutover: the older allow-all egress rules (service_out) are left in place, no longer managed, instead of being
# deleted in parallel with creating the tightened rules above (a gap with no egress rule drops connections). Delete them
# by hand once the tightened rules exist (STATEFUL_RESOURCES.md, "Cutover clean-up").
removed {
  from = aws_vpc_security_group_egress_rule.service_out
  lifecycle {
    destroy = false
  }
}

# ---- island front door: VPC endpoint service and the operator-side consumer endpoint (S16) -----------------------------
# Island placement only. The island NLB is published as an endpoint service; the operator VPC reaches it through an
# interface endpoint whose ENIs sit in existing_edge_subnet_ids (one per AZ, matching the island AZs). This is the only
# ingress path into the island from the operator VPC. Scope: the allowed principal is this account's root and the
# endpoint SG admits only ingress_cidrs on 443. Operator DNS records are out of scope here.
data "aws_caller_identity" "current" {
  count = var.existing_vpc_service_placement == "island" ? 1 : 0
}

resource "aws_vpc_endpoint_service" "island" {
  count                      = var.existing_vpc_service_placement == "island" ? 1 : 0
  acceptance_required        = false
  network_load_balancer_arns = [aws_lb.island_nlb[0].arn]
  allowed_principals         = ["arn:aws:iam::${data.aws_caller_identity.current[0].account_id}:root"]
}

resource "aws_security_group" "island_consumer_endpoint" {
  count       = var.existing_vpc_service_placement == "island" ? 1 : 0
  name        = "${local.name}-island-consumer-endpoint"
  description = "Operator-side endpoint to the island front door: 443 from ingress_cidrs only"
  vpc_id      = var.existing_vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "island_consumer_endpoint_https" {
  for_each          = var.existing_vpc_service_placement == "island" ? toset(var.ingress_cidrs) : toset([])
  security_group_id = aws_security_group.island_consumer_endpoint[0].id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = each.value
  description       = "HTTPS to the island front door from ${each.value}"
}

resource "aws_vpc_endpoint" "island_consumer" {
  count              = var.existing_vpc_service_placement == "island" ? 1 : 0
  vpc_id             = var.existing_vpc_id
  service_name       = aws_vpc_endpoint_service.island[0].service_name
  vpc_endpoint_type  = "Interface"
  subnet_ids         = var.existing_edge_subnet_ids
  security_group_ids = [aws_security_group.island_consumer_endpoint[0].id]
  # The service must exist and allow this principal before the endpoint connection is requested.
  depends_on = [aws_vpc_endpoint_service.island]
}
