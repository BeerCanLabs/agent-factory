# Platform egress (private network). Agents never use this path: their subnets have no default route and they reach
# the internet only through the gatekeeper-egress proxy on 8081. This is how the platform services in the private
# service subnets (control plane, gatekeeper-egress, gatekeeper-ingress, console) reach providers, Discord and AWS
# APIs that have no VPC endpoint.
#
#   dual_homed (default): one EC2 container instance in the ECS cluster that hosts the gatekeeper-egress task. eth0 sits
#     in a private service subnet (it is the service subnets' default route); eth1 sits in an edge subnet with its own
#     Elastic IP and a security group with NO inbound rules. The host forwards and source-NATs service traffic out of
#     eth1. No NAT gateway cost. EC2 auto-recovery keeps both interfaces and the EIP on a hardware fault.
#   nat (enterprise opt-in): a dedicated managed NAT gateway in an edge subnet; gatekeeper-egress runs on Fargate.
#   none: no default route at all. Needs acknowledge_no_egress = true and is flagged by validation and CI.

data "aws_ssm_parameter" "ecs_ami" {
  count = var.egress_mode == "dual_homed" ? 1 : 0
  name  = "/aws/service/ecs/optimized-ami/amazon-linux-2023/recommended/image_id"
}

resource "aws_security_group" "egress_host" {
  count       = var.egress_mode == "dual_homed" ? 1 : 0
  name        = "${local.name}-egress-host"
  description = "gatekeeper-egress host eth0: forwarded platform traffic from the private service subnets"
  vpc_id      = local.service_vpc_id
  ingress {
    protocol        = "-1"
    from_port       = 0
    to_port         = 0
    security_groups = [aws_security_group.control_plane.id, aws_security_group.gatekeeper_ingress.id, aws_security_group.gatekeeper_egress.id]
    description     = "platform services only (never agents)"
  }
  egress {
    protocol    = "-1"
    from_port   = 0
    to_port     = 0
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "egress_edge" {
  count       = var.egress_mode == "dual_homed" ? 1 : 0
  name        = "${local.name}-egress-edge"
  description = "gatekeeper-egress host eth1 (public): no inbound"
  vpc_id      = local.edge_vpc_id
  egress {
    protocol    = "-1"
    from_port   = 0
    to_port     = 0
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_network_interface" "egress_private" {
  count             = var.egress_mode == "dual_homed" ? 1 : 0
  subnet_id         = local.service_subnet_ids[0]
  security_groups   = [aws_security_group.egress_host[0].id]
  source_dest_check = false
  tags              = { Name = "${local.name}-egress-eth0" }
}

resource "aws_network_interface" "egress_public" {
  count             = var.egress_mode == "dual_homed" ? 1 : 0
  subnet_id         = local.edge_subnet_ids[0]
  security_groups   = [aws_security_group.egress_edge[0].id]
  source_dest_check = false
  tags              = { Name = "${local.name}-egress-eth1" }
}

resource "aws_eip" "egress" {
  count             = var.egress_mode == "dual_homed" ? 1 : 0
  domain            = "vpc"
  network_interface = aws_network_interface.egress_public[0].id
  tags              = { Name = "${local.name}-egress" }
}

resource "aws_iam_role" "egress_host" {
  count = var.egress_mode == "dual_homed" ? 1 : 0
  name  = "${local.name}-egress-host"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy_attachment" "egress_host" {
  for_each   = var.egress_mode == "dual_homed" ? toset(["service-role/AmazonEC2ContainerServiceforEC2Role", "AmazonSSMManagedInstanceCore"]) : toset([])
  role       = aws_iam_role.egress_host[0].name
  policy_arn = "arn:aws:iam::aws:policy/${each.key}"
}

resource "aws_iam_instance_profile" "egress_host" {
  count = var.egress_mode == "dual_homed" ? 1 : 0
  name  = "${local.name}-egress-host"
  role  = aws_iam_role.egress_host[0].name
}

resource "aws_instance" "egress_host" {
  count                = var.egress_mode == "dual_homed" ? 1 : 0
  ami                  = data.aws_ssm_parameter.ecs_ami[0].value
  instance_type        = var.egress_instance_type
  iam_instance_profile = aws_iam_instance_profile.egress_host[0].name
  network_interface {
    device_index         = 0
    network_interface_id = aws_network_interface.egress_private[0].id
  }
  network_interface {
    device_index         = 1
    network_interface_id = aws_network_interface.egress_public[0].id
  }
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
  root_block_device {
    encrypted   = true
    volume_size = 30
    volume_type = "gp3"
  }
  user_data = templatefile("${path.module}/egress-host.sh.tpl", {
    cluster    = local.name
    vpc_cidr   = local.service_vpc_cidr
    private_gw = cidrhost(local.service_subnet_cidrs[0], 1)
    public_gw  = cidrhost(local.edge_subnet_cidrs[0], 1)
  })
  user_data_replace_on_change = true
  tags                        = { Name = "${local.name}-gatekeeper-egress-host" }
  lifecycle {
    ignore_changes = [ami]
  }
  depends_on = [aws_eip.egress]
}

resource "aws_cloudwatch_metric_alarm" "egress_host_recover" {
  count               = var.egress_mode == "dual_homed" ? 1 : 0
  alarm_name          = "${local.name}-egress-host-recover"
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_System"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  dimensions          = { InstanceId = aws_instance.egress_host[0].id }
  alarm_actions       = concat(["arn:aws:automate:${var.aws_region}:ec2:recover"], local.alarm_actions)
}

# R5 (GAP-484): the operating system stopped answering while the hardware is fine. Recovery does not cover that; a reboot does.
resource "aws_cloudwatch_metric_alarm" "egress_host_reboot" {
  count               = var.egress_mode == "dual_homed" ? 1 : 0
  alarm_name          = "${local.name}-egress-host-reboot"
  alarm_description   = "The outbound host stopped answering its instance check. AWS reboots it."
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_Instance"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  dimensions          = { InstanceId = aws_instance.egress_host[0].id }
  alarm_actions       = concat(["arn:aws:automate:${var.aws_region}:ec2:reboot"], local.alarm_actions)
}

# R5 (GAP-484): the host keeps the image it was made from (ignore_changes above), so its packages are patched in place, once
# a week, and it reboots only when a patch needs it. Outbound traffic stops for the few minutes a reboot takes.
resource "aws_ssm_maintenance_window" "egress_host_patch" {
  count             = var.egress_mode == "dual_homed" ? 1 : 0
  name              = "${local.name}-egress-host-patch"
  schedule          = var.egress_host_patch_schedule
  schedule_timezone = "UTC"
  duration          = 2
  cutoff            = 1
}

resource "aws_ssm_maintenance_window_target" "egress_host_patch" {
  count         = var.egress_mode == "dual_homed" ? 1 : 0
  window_id     = aws_ssm_maintenance_window.egress_host_patch[0].id
  name          = "egress-host"
  resource_type = "INSTANCE"
  targets {
    key    = "InstanceIds"
    values = [aws_instance.egress_host[0].id]
  }
}

resource "aws_ssm_maintenance_window_task" "egress_host_patch" {
  count           = var.egress_mode == "dual_homed" ? 1 : 0
  window_id       = aws_ssm_maintenance_window.egress_host_patch[0].id
  name            = "patch"
  task_type       = "RUN_COMMAND"
  task_arn        = "AWS-RunPatchBaseline"
  priority        = 1
  max_concurrency = "1"
  max_errors      = "1"
  targets {
    key    = "WindowTargetIds"
    values = [aws_ssm_maintenance_window_target.egress_host_patch[0].id]
  }
  task_invocation_parameters {
    run_command_parameters {
      timeout_seconds = 3600
      parameter {
        name   = "Operation"
        values = ["Install"]
      }
      parameter {
        name   = "RebootOption"
        values = ["RebootIfNeeded"]
      }
    }
  }
}

# The private service subnets' only default route (none when egress_mode = none).
moved {
  from = aws_route.service_default_dual_homed
  to   = aws_route.service_default_dual_homed[0]
}

moved {
  from = aws_route.service_default_nat
  to   = aws_route.service_default_nat[0]
}

resource "aws_route" "service_default_dual_homed" {
  count                  = var.existing_vpc_id == null && var.egress_mode == "dual_homed" ? 1 : 0
  route_table_id         = aws_route_table.service_private[0].id
  destination_cidr_block = "0.0.0.0/0"
  network_interface_id   = aws_network_interface.egress_private[0].id
}

# nat mode: one EIP, NAT gateway and default route per AZ. NAT i lives in edge subnet i and serves service table i.
# Existing-VPC mode creates none of them: the operator's own egress path serves the service subnets. Both were already
# indexed, so default-mode addresses do not change; the moved blocks keep the S5 checker satisfied and are no-ops.
moved {
  from = aws_eip.nat
  to   = aws_eip.nat[0]
}

moved {
  from = aws_nat_gateway.egress
  to   = aws_nat_gateway.egress[0]
}

resource "aws_eip" "nat" {
  count  = var.existing_vpc_id == null && var.egress_mode == "nat" ? var.az_count : 0
  domain = "vpc"
  tags   = { Name = count.index == 0 ? "${local.name}-nat" : "${local.name}-nat-${count.index}" }
}

resource "aws_nat_gateway" "egress" {
  count         = var.existing_vpc_id == null && var.egress_mode == "nat" ? var.az_count : 0
  allocation_id = aws_eip.nat[count.index].id
  subnet_id     = local.edge_subnet_ids[count.index]
  tags          = { Name = count.index == 0 ? "${local.name}-egress-nat" : "${local.name}-egress-nat-${count.index}" }
}

resource "aws_route" "service_default_nat" {
  count                  = var.existing_vpc_id == null && var.egress_mode == "nat" ? var.az_count : 0
  route_table_id         = aws_route_table.service_private[count.index].id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.egress[count.index].id
}

# Option A island egress (island_egress = own_nat): one EIP, NAT gateway and default route per AZ. NAT i sits in public
# egress subnet i and serves egress-task table i. The only internet routes on the island are the public table's IGW route
# (network.tf) and these; service, agent and front-door tables never get one.
resource "aws_eip" "island_nat" {
  count  = local.island_own_nat ? var.az_count : 0
  domain = "vpc"
  tags   = { Name = "${local.name}-island-nat-${count.index}" }
}

resource "aws_nat_gateway" "island_egress" {
  count         = local.island_own_nat ? var.az_count : 0
  allocation_id = aws_eip.island_nat[count.index].id
  subnet_id     = local.island_public_subnet_ids[count.index]
  tags          = { Name = "${local.name}-island-egress-nat-${count.index}" }
  depends_on    = [aws_internet_gateway.island]
}

resource "aws_route" "island_egress_default" {
  count                  = local.island_own_nat ? var.az_count : 0
  route_table_id         = aws_route_table.island_egress_task[count.index].id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.island_egress[count.index].id
}

check "dual_homed_single_egress_host" {
  assert {
    condition     = !(var.egress_mode == "dual_homed" && var.az_count > 2)
    error_message = "egress_mode = dual_homed with az_count > 2: the egress host stays in AZ 0, so the other AZs reach the internet cross-AZ through it (single point of failure plus cross-AZ data transfer). Use egress_mode = nat for per-AZ egress."
  }
}
