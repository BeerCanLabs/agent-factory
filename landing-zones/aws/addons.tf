# §6.20 AS1, AS2, AS4 (GAP-423, TSK-516): the place where add-on services run on AWS. The landing zone makes it once;
# the control plane (property-manager addon-host-ecs.ts) makes, changes and removes the pieces of one add-on through the
# factory API: its ECS service, task definition, Cloud Map name and EFS access point. A platform deploy never adds or
# removes an add-on (L1).
#
# An add-on task runs in the agent subnets (no internet) in its own security group: reachable only from the console and
# the control plane (the control-plane group) and from the gatekeeper-egress, which brings the agents' calls (AS6); never
# from an agent itself. It reaches only the control plane, the gatekeeper-egress, the AWS
# endpoints, the VPC resolver, the task metadata address and its own file system.

variable "enable_addon_services" {
  type        = bool
  default     = true
  description = "§6.20: provide the place where add-on services run (security group, file system, roles, the control plane's permissions to manage them). Off: PUT /api/v1/addons answers 501."
}

locals {
  # Add-ons run beside the agents and reach the console's group by reference, so they need the agents and the services in
  # one VPC (the default and island placements). Placement existing (agents across a peering) does not offer them yet.
  addons_on = var.enable_addon_services && local.agents_same_vpc_as_services
  # The control plane's add-on host settings; empty when add-ons are off.
  addon_control_plane_env = local.addons_on ? [
    { name = "FACTORY_ADDON_HOST", value = "ecs" },
    { name = "FACTORY_ADDON_ECS_SUBNETS", value = join(",", local.agents_subnet_ids) },
    { name = "FACTORY_ADDON_ECS_SECURITY_GROUPS", value = aws_security_group.addons[0].id },
    { name = "FACTORY_ADDON_EFS_ID", value = aws_efs_file_system.addons[0].id },
    { name = "FACTORY_ADDON_NAMESPACE_ID", value = aws_service_discovery_private_dns_namespace.factory.id },
    { name = "FACTORY_ADDON_NAMESPACE_NAME", value = local.ns },
    { name = "FACTORY_ADDON_EXECUTION_ROLE_ARN", value = aws_iam_role.addon_execution[0].arn },
    { name = "FACTORY_ADDON_TASK_ROLE_ARN", value = aws_iam_role.addon_task[0].arn },
    { name = "FACTORY_ADDON_FAMILY", value = local.name },
  ] : []
  addon_console_env = local.addons_on ? [
    { name = "FACTORY_CONSOLE_ADDON_UPSTREAM", value = "http://factory-addon-{name}.${local.ns}:{port}" },
  ] : []
  # AS6: where the gatekeeper-egress finds an add-on an agent may call. Unset (add-ons off): it answers addon_unavailable.
  addon_gatekeeper_env = local.addons_on ? [
    { name = "FACTORY_GATEKEEPER_ADDON_UPSTREAM", value = "http://factory-addon-{name}.${local.ns}:{port}" },
  ] : []
}

# The description is not changed for AS6: AWS replaces a group whose description changes, and running add-ons are in this one.
resource "aws_security_group" "addons" {
  count       = local.addons_on ? 1 : 0
  name        = "${local.name}-addons"
  description = "Add-on services (AS4): reachable from the console and control plane only"
  vpc_id      = local.agents_vpc_id
  # The endpoints exist before an older install's open 443 rule is replaced (GAP-480).
  depends_on = [aws_vpc_endpoint.interface]

  egress {
    protocol        = "tcp"
    from_port       = 8088
    to_port         = 8088
    security_groups = [aws_security_group.control_plane.id]
    description     = "factory API"
  }
  egress {
    protocol        = "tcp"
    from_port       = 8081
    to_port         = 8081
    security_groups = [aws_security_group.gatekeeper_egress.id]
    description     = "gatekeeper-egress"
  }
  egress {
    protocol        = "tcp"
    from_port       = 443
    to_port         = 443
    security_groups = [aws_security_group.endpoints.id]
    prefix_list_ids = [aws_vpc_endpoint.s3.prefix_list_id]
    description     = ""
  }
  egress {
    protocol        = "tcp"
    from_port       = 2049
    to_port         = 2049
    security_groups = [aws_security_group.addons_efs[0].id]
    description     = "add-on data"
  }
  egress {
    protocol    = "udp"
    from_port   = 53
    to_port     = 53
    cidr_blocks = ["${cidrhost(local.agents_vpc_cidr, 2)}/32"]
    description = ""
  }
  egress {
    protocol    = "tcp"
    from_port   = 53
    to_port     = 53
    cidr_blocks = ["${cidrhost(local.agents_vpc_cidr, 2)}/32"]
    description = "VPC resolver, TCP fallback"
  }
  egress {
    protocol    = "tcp"
    from_port   = 80
    to_port     = 80
    cidr_blocks = ["169.254.170.2/32"]
    description = "ECS task metadata and IAM credentials endpoint"
  }
}

# The console reaches an add-on on its port, and so does the control plane's health probe.
resource "aws_vpc_security_group_ingress_rule" "addons_from_console" {
  count                        = local.addons_on ? 1 : 0
  security_group_id            = aws_security_group.addons[0].id
  ip_protocol                  = "tcp"
  from_port                    = 1024
  to_port                      = 65535
  referenced_security_group_id = aws_security_group.console.id
  description                  = "add-on from console"
}

resource "aws_vpc_security_group_ingress_rule" "addons_from_control_plane" {
  count                        = local.addons_on ? 1 : 0
  security_group_id            = aws_security_group.addons[0].id
  ip_protocol                  = "tcp"
  from_port                    = 1024
  to_port                      = 65535
  referenced_security_group_id = aws_security_group.control_plane.id
  description                  = "add-on health probe from the control plane"
}

# §6.20 AS6 (GAP-540): an agent's call reaches an add-on only through the gatekeeper-egress, which checks it and signs it.
# Its own egress already covers every VPC address, so only this side opens. The agents' group is never named here (E1).
resource "aws_vpc_security_group_ingress_rule" "addons_from_gatekeeper_egress" {
  count                        = local.addons_on && !local.island_option_b ? 1 : 0
  security_group_id            = aws_security_group.addons[0].id
  ip_protocol                  = "tcp"
  from_port                    = 1024
  to_port                      = 65535
  referenced_security_group_id = aws_security_group.gatekeeper_egress.id
  description                  = "agent calls to add-ons from gatekeeper-egress"
}

# Island option B: the gatekeeper-egress is in the operator VPC, so its egress subnets are named by CIDR, as for 8088.
resource "aws_vpc_security_group_ingress_rule" "addons_from_gatekeeper_egress_cidr" {
  for_each          = local.addons_on && local.island_option_b ? { for i, c in local.island_egress_subnet_cidrs : "addons_from_gw_${i}" => c } : {}
  security_group_id = aws_security_group.addons[0].id
  ip_protocol       = "tcp"
  from_port         = 1024
  to_port           = 65535
  cidr_ipv4         = each.value
  description       = "agent calls to add-ons from gatekeeper-egress"
}

# The add-on's own server calls to the factory API (sign-in discovery, token, whoami) land on the control plane on 8088.
# The add-on group's egress names the control plane; this is the matching ingress, without which those calls time out.
# 8081 to the gatekeeper-egress is opened with the add-on's egress policy (TSK-515), not here.
resource "aws_vpc_security_group_ingress_rule" "control_plane_from_addons" {
  count                        = local.addons_on ? 1 : 0
  security_group_id            = aws_security_group.control_plane.id
  ip_protocol                  = "tcp"
  from_port                    = 8088
  to_port                      = 8088
  referenced_security_group_id = aws_security_group.addons[0].id
  description                  = "factory API from add-ons"
}

# ---- add-on data: one file system, one access point per add-on (made by the control plane) --------------------------

resource "aws_security_group" "addons_efs" {
  count       = local.addons_on ? 1 : 0
  name        = "${local.name}-addons-efs"
  description = "Add-on data file system"
  vpc_id      = local.agents_vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "addons_efs_from_addons" {
  count                        = local.addons_on ? 1 : 0
  security_group_id            = aws_security_group.addons_efs[0].id
  ip_protocol                  = "tcp"
  from_port                    = 2049
  to_port                      = 2049
  referenced_security_group_id = aws_security_group.addons[0].id
  description                  = "add-on data"
}

resource "aws_efs_file_system" "addons" {
  count     = local.addons_on ? 1 : 0
  encrypted = true
  tags      = { Name = "${local.name}-addons" }
}

# §6.13 R1: an add-on's data is the factory's to keep, like the ledger volume.
resource "aws_efs_backup_policy" "addons" {
  count          = local.addons_on ? 1 : 0
  file_system_id = aws_efs_file_system.addons[0].id
  backup_policy {
    status = "ENABLED"
  }
}

# P3 (GAP-481): encrypted mounts through an access point only. The add-on task role's own policy grants the mount.
resource "aws_efs_file_system_policy" "addons" {
  count          = local.addons_on ? 1 : 0
  file_system_id = aws_efs_file_system.addons[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AddonTasksThroughAnAccessPoint"
        Effect    = "Allow"
        Principal = { AWS = aws_iam_role.addon_task[0].arn }
        Action    = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
        Resource  = aws_efs_file_system.addons[0].arn
        Condition = { Null = { "elasticfilesystem:AccessPointArn" = "false" } }
      },
      {
        Sid       = "EncryptedOnly"
        Effect    = "Deny"
        Principal = { AWS = "*" }
        Action    = ["elasticfilesystem:Client*"]
        Resource  = aws_efs_file_system.addons[0].arn
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "AccessPointOnly"
        Effect    = "Deny"
        Principal = { AWS = "*" }
        Action    = ["elasticfilesystem:Client*"]
        Resource  = aws_efs_file_system.addons[0].arn
        Condition = { Null = { "elasticfilesystem:AccessPointArn" = "true" } }
      },
    ]
  })
}

resource "aws_efs_mount_target" "addons" {
  count           = local.addons_on ? length(local.agents_subnet_ids) : 0
  file_system_id  = aws_efs_file_system.addons[0].id
  subnet_id       = local.agents_subnet_ids[count.index]
  security_groups = [aws_security_group.addons_efs[0].id]
}

# ---- roles ------------------------------------------------------------------------------------------------------------

# One task role for every add-on: it may mount the add-on file system through an access point, and nothing else (AS4:
# an add-on talks to the factory only through the factory API, with credentials the factory gives it).
resource "aws_iam_role" "addon_task" {
  count              = local.addons_on ? 1 : 0
  name               = "${local.name}-addon-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy" "addon_task" {
  count = local.addons_on ? 1 : 0
  name  = "addon-data"
  role  = aws_iam_role.addon_task[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "MountOwnDataThroughAnAccessPoint"
      Effect    = "Allow"
      Action    = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
      Resource  = aws_efs_file_system.addons[0].arn
      Condition = { Bool = { "elasticfilesystem:AccessedViaMountTarget" = "true" }, "Null" = { "elasticfilesystem:AccessPointArn" = "false" } }
    }]
  })
}

# The control plane manages add-ons: only services named factory-addon-* in this cluster, access points on the add-on
# file system, names in the factory namespace, and passing the add-on task role and the add-on start-up role to ECS.
resource "aws_iam_policy" "control_plane_addons" {
  count = local.addons_on ? 1 : 0
  name  = "${local.name}-control-plane-addons"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ManageAddonServices"
        Effect   = "Allow"
        Action   = ["ecs:CreateService", "ecs:UpdateService", "ecs:DeleteService", "ecs:DescribeServices", "ecs:TagResource"]
        Resource = "arn:aws:ecs:${var.aws_region}:${var.account_id}:service/${aws_ecs_cluster.factory.name}/factory-addon-*"
      },
      {
        Sid      = "TagAddonTaskDefinitions"
        Effect   = "Allow"
        Action   = ["ecs:TagResource"]
        Resource = "arn:aws:ecs:${var.aws_region}:${var.account_id}:task-definition/${local.name}-addon-*:*"
      },
      {
        # Metadata only; does not support resource-level permissions.
        Sid      = "ReadTaskDefinitions"
        Effect   = "Allow"
        Action   = ["ecs:DescribeTaskDefinition"]
        Resource = "*"
      },
      {
        Sid      = "ManageAddonAccessPoints"
        Effect   = "Allow"
        Action   = ["elasticfilesystem:CreateAccessPoint", "elasticfilesystem:DescribeAccessPoints", "elasticfilesystem:TagResource"]
        Resource = aws_efs_file_system.addons[0].arn
      },
      {
        Sid       = "DeleteAddonAccessPoints"
        Effect    = "Allow"
        Action    = ["elasticfilesystem:DeleteAccessPoint", "elasticfilesystem:DescribeAccessPoints"]
        Resource  = "arn:aws:elasticfilesystem:${var.aws_region}:${var.account_id}:access-point/*"
        Condition = { StringEquals = { "aws:ResourceTag/factory.addon-fs" = aws_efs_file_system.addons[0].id } }
      },
      {
        Sid      = "ManageAddonNames"
        Effect   = "Allow"
        Action   = ["servicediscovery:CreateService", "servicediscovery:DeleteService", "servicediscovery:GetService", "servicediscovery:ListServices", "servicediscovery:TagResource", "servicediscovery:GetNamespace"]
        Resource = "*"
      },
      {
        Sid       = "PassAddonRolesToEcsTasks"
        Effect    = "Allow"
        Action    = ["iam:PassRole"]
        Resource  = [aws_iam_role.addon_task[0].arn, aws_iam_role.addon_execution[0].arn]
        Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      },
    ]
  })
}

resource "aws_iam_role_policy_attachment" "control_plane_addons" {
  count      = local.addons_on ? 1 : 0
  role       = aws_iam_role.control_plane.name
  policy_arn = aws_iam_policy.control_plane_addons[0].arn
}

# The control plane manages add-on access points (EFS) and names (Cloud Map) through their AWS APIs. Under island
# placement it has no route to the internet, so those APIs get interface endpoints too (the AWS SDK never uses the
# egress tunnel). Elsewhere the control plane reaches them as it reaches the other AWS APIs.
resource "aws_vpc_endpoint" "addon_interface" {
  for_each            = local.addons_on && var.existing_vpc_id != null && var.existing_vpc_service_placement == "island" ? toset(["elasticfilesystem", "servicediscovery"]) : toset([])
  vpc_id              = local.agents_vpc_id
  service_name        = "com.amazonaws.${var.aws_region}.${each.key}"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = local.interface_endpoint_subnet_ids
  security_group_ids  = [aws_security_group.endpoints.id]
  private_dns_enabled = true
  policy              = data.aws_iam_policy_document.endpoint_same_account.json
}
