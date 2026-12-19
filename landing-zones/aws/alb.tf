# HTTPS only. Port 80 exists solely to redirect.
# enable_public_alb = false omits the public ALB. Island placement
# always keeps its internal ALB. moved blocks keep today's default-install addresses.
moved {
  from = aws_lb.factory
  to   = aws_lb.factory[0]
}

resource "aws_lb" "factory" {
  count                      = local.alb_enabled ? 1 : 0
  name                       = local.name
  internal                   = var.existing_vpc_service_placement == "island" ? true : var.alb_internal
  load_balancer_type         = "application"
  security_groups            = [aws_security_group.alb.id]
  subnets                    = var.existing_vpc_service_placement == "island" ? local.island_front_door_subnet_ids : local.edge_subnet_ids
  drop_invalid_header_fields = true
  idle_timeout               = 300
  # Safe cutover: the edge subnets reach the internet (their route table association exists) before the load balancer
  # moves into them, so its nodes are never placed in a subnet without a route.
  depends_on = [aws_route_table_association.edge, aws_route_table_association.edge_alb_ha]
}

# §6.12 A1: the load balancer accepts only the sources chosen by var.ingress_mode (443, and 80 which only redirects).
# cloudflare and cidrs admit var.ingress_cidrs; open admits any source. ::/0 is inert while the load balancer is IPv4 only.
locals {
  # Island placement: the ALB is internal and admits only the NLB's front-door subnets; client CIDRs are enforced at the endpoint SG.
  alb_sources_v4 = var.existing_vpc_service_placement == "island" ? local.island_front_door_subnet_cidrs : var.ingress_mode == "open" ? ["0.0.0.0/0"] : var.ingress_cidrs
  alb_sources_v6 = var.existing_vpc_service_placement == "island" ? [] : var.ingress_mode == "open" ? ["::/0"] : []
  alb_source_tag = var.ingress_mode == "cidrs" ? "allowed source" : var.ingress_mode == "open" ? "any source" : "identity-aware proxy"
}

# Island front-door hostnames: ui, auth and api. The front_door rule routes all three (to the console, or the control plane
# without a console image); everything else gets the listener's fixed 404.
locals {
  island_placement        = var.existing_vpc_service_placement == "island"
  island_front_door_hosts = compact([var.ui_hostname, var.auth_hostname, var.api_hostname])
  # A name is covered by an exact entry or by a one-label wildcard entry (*.internal.example covers a.internal.example only).
  island_certificate_covers_hosts = !local.island_placement || length(var.certificate_domains) == 0 || alltrue([
    for h in local.island_front_door_hosts : anytrue([
      for d in var.certificate_domains : d == h || (startswith(d, "*.") && endswith(h, substr(d, 1, -1)) && length(split(".", h)) == length(split(".", d)))
    ])
  ])
}

resource "aws_vpc_security_group_ingress_rule" "alb_from_proxy" {
  for_each          = !local.alb_enabled || var.existing_vpc_service_placement == "island" ? {} : { for p in setproduct([443, 80], local.alb_sources_v4) : "${p[0]} ${p[1]}" => p }
  security_group_id = aws_security_group.alb.id
  ip_protocol       = "tcp"
  from_port         = each.value[0]
  to_port           = each.value[0]
  cidr_ipv4         = each.value[1]
  description       = local.alb_source_tag
}

resource "aws_vpc_security_group_ingress_rule" "alb_from_proxy_v6" {
  for_each          = !local.alb_enabled || var.existing_vpc_service_placement == "island" ? {} : { for p in setproduct([443, 80], local.alb_sources_v6) : "${p[0]} ${p[1]}" => p }
  security_group_id = aws_security_group.alb.id
  ip_protocol       = "tcp"
  from_port         = each.value[0]
  to_port           = each.value[0]
  cidr_ipv6         = each.value[1]
  description       = local.alb_source_tag
}

# Island placement: 443 and 80 from the front-door subnet CIDRs (the NLB's), one rule per subnet and port.
resource "aws_vpc_security_group_ingress_rule" "alb_from_island_front_door" {
  for_each          = var.existing_vpc_service_placement == "island" ? { for p in setproduct([443, 80], local.alb_sources_v4) : "${p[0]} ${p[1]}" => p } : {}
  security_group_id = aws_security_group.alb.id
  ip_protocol       = "tcp"
  from_port         = each.value[0]
  to_port           = each.value[0]
  cidr_ipv4         = each.value[1]
  description       = "front-door subnet"
}

moved {
  from = aws_lb_target_group.control
  to   = aws_lb_target_group.control[0]
}

resource "aws_lb_target_group" "control" {
  count       = local.alb_enabled ? 1 : 0
  name        = "${local.name}-cp"
  port        = 8088
  protocol    = "HTTP"
  vpc_id      = var.existing_vpc_service_placement == "island" ? aws_vpc.island[0].id : local.edge_vpc_id # the VPC of the targets (island services under island placement)
  target_type = "ip"
  # GAP-176: a stopped control plane gets SIGTERM only after draining. With the 300 s default it kept running, unreachable
  # by agents, and halted every live run for a lost heartbeat. Agents' long polls retry, so a short drain is enough.
  deregistration_delay = 15
  # S16 (D22): main-port health needs a key; the ALB probes the private listener only it can reach.
  # GAP-288: healthy after 2 probes 10 s apart (20 s) once the control plane listens, not several probes 30 s apart (the
  # ALB defaults, a minute or more); the unhealthy window stays 90 s (9 x 10 s), so a busy control plane is no likelier
  # to be stopped than before.
  health_check {
    path                = "/healthz"
    port                = "8089"
    matcher             = "200"
    interval            = 10
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 9
  }
}

resource "aws_lb_target_group" "garrison" {
  count       = local.garrison_enabled && local.alb_enabled ? 1 : 0
  name        = "${local.name}-garrison"
  port        = 3000
  protocol    = "HTTP"
  vpc_id      = var.existing_vpc_service_placement == "island" ? aws_vpc.island[0].id : local.edge_vpc_id # the VPC of the targets (island services under island placement)
  target_type = "ip"
  health_check {
    path                = "/api/v1/health"
    matcher             = "200"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

moved {
  from = aws_lb_listener.https
  to   = aws_lb_listener.https[0]
}

resource "aws_lb_listener" "https" {
  count             = local.alb_enabled ? 1 : 0
  load_balancer_arn = aws_lb.factory[0].arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn
  # Private network: a host the deployment did not name gets a fixed 404, never a fall-through to the control plane.
  # unmatched_host_action = "control_plane" keeps an older deployment's fall-through while it cuts over. Island placement
  # is new, so it always gets the 404: an unknown Host header never reaches a target group.
  dynamic "default_action" {
    for_each = var.unmatched_host_action == "not_found" || local.island_placement ? [1] : []
    content {
      type = "fixed-response"
      fixed_response {
        content_type = "text/plain"
        message_body = "not found"
        status_code  = "404"
      }
    }
  }
  # Island placement: the certificates must cover the ui, auth and api hostnames (checked when certificate_domains is set).
  lifecycle {
    precondition {
      condition     = local.island_certificate_covers_hosts
      error_message = "certificate_domains does not cover every island front-door hostname (ui_hostname, auth_hostname, api_hostname)."
    }
  }
  dynamic "default_action" {
    for_each = var.unmatched_host_action == "control_plane" && !local.island_placement ? [1] : []
    content {
      type             = "forward"
      target_group_arn = aws_lb_target_group.control[0].arn
    }
  }
}

# The deployment's public front door: auth.<domain> and api.<domain> (plus any opt-in extra hosts). With a console
# image they go to the console, which proxies /api/v1, /login, OAuth and /mcp to the control plane; without one,
# straight to the control plane.
resource "aws_lb_listener_rule" "front_door" {
  for_each     = local.alb_enabled ? { for i, c in local.front_door_chunks : tostring(i) => c } : {}
  listener_arn = aws_lb_listener.https[0].arn
  priority     = local.free_rule_priorities[tonumber(each.key)]
  lifecycle {
    precondition {
      condition     = length(local.free_rule_priorities) >= length(local.front_door_chunks) + length(local.control_plane_chunks)
      error_message = "Not enough free listener-rule priorities from front_door_priority; raise it or shrink reserved_listener_priorities."
    }
  }
  action {
    type             = "forward"
    target_group_arn = var.console_image != "" ? aws_lb_target_group.console[0].arn : aws_lb_target_group.control[0].arn
  }
  condition {
    host_header {
      values = each.value
    }
  }
}

# Extra SNI certificates for deployments that serve several hostnames (one ACM cert per host).
resource "aws_lb_listener_certificate" "extra" {
  for_each        = local.alb_enabled ? toset(var.additional_certificate_arns) : toset([])
  listener_arn    = aws_lb_listener.https[0].arn
  certificate_arn = each.value
}

moved {
  from = aws_lb_listener.http_redirect
  to   = aws_lb_listener.http_redirect[0]
}

resource "aws_lb_listener" "http_redirect" {
  count             = local.alb_enabled ? 1 : 0
  load_balancer_arn = aws_lb.factory[0].arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

resource "aws_lb_target_group" "console" {
  count       = var.console_image != "" && local.alb_enabled ? 1 : 0
  name        = "${local.name}-console"
  port        = 3000
  protocol    = "HTTP"
  vpc_id      = var.existing_vpc_service_placement == "island" ? aws_vpc.island[0].id : local.edge_vpc_id # the VPC of the targets (island services under island placement)
  target_type = "ip"
  # Front-door Phase 0 (R17): probe the console's private listener, which only the ALB can reach, so the public
  # health endpoints can refuse anonymous callers (FACTORY_CONSOLE_ANON_LIVENESS=off).
  health_check {
    path                = "/healthz"
    port                = "3001"
    matcher             = "200"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

# Opt-in (enable_garrison, off by default).
resource "aws_lb_listener_rule" "garrison_route" {
  count        = local.garrison_enabled && local.alb_enabled ? 1 : 0
  listener_arn = aws_lb_listener.https[0].arn
  priority     = 20

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.garrison[0].arn
  }

  condition {
    host_header {
      values = [var.garrison_hostname]
    }
  }
}

# Webhooks that wake agents (signature-verified, no interactive login) reach the control plane on the api. host; it
# forwards gatekeeper-ingress hooks internally (control-plane ingress-hooks.ts). gatekeeper-ingress and
# gatekeeper-egress have no load-balancer route. This rule also keeps the control-plane target group attached.
moved {
  from = aws_lb_listener_rule.api_hooks
  to   = aws_lb_listener_rule.api_hooks[0]
}

resource "aws_lb_listener_rule" "api_hooks" {
  count        = local.alb_enabled ? 1 : 0
  listener_arn = aws_lb_listener.https[0].arn
  priority     = 25
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.control[0].arn
  }
  condition {
    host_header {
      values = [var.api_hostname]
    }
  }
  condition {
    path_pattern {
      values = ["/api/v1/hooks/*", "/hooks/*"]
    }
  }
}

# Opt-in hosts that go straight to the control plane (var.control_plane_hostnames), after the front-door rules.
resource "aws_lb_listener_rule" "control_plane_hosts" {
  for_each     = local.alb_enabled ? { for i, c in local.control_plane_chunks : tostring(i) => c } : {}
  listener_arn = aws_lb_listener.https[0].arn
  priority     = local.free_rule_priorities[length(local.front_door_chunks) + tonumber(each.key)]
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.control[0].arn
  }
  condition {
    host_header {
      values = each.value
    }
  }
}

# ---- island front door: internal NLB in front of the ALB ---------------------------------------------------------------
# Island placement only. The NLB carries TCP 443 passthrough (TLS ends at the ALB) and has no security group. It targets the
# ALB with preserve_client_ip off, so the ALB sees the NLB's address, never a client IP. Health check tuning is S15; the
# endpoint service that fronts this NLB is in network.tf (S16).
resource "aws_lb" "island_nlb" {
  count              = var.existing_vpc_service_placement == "island" ? 1 : 0
  name               = "${local.name}-nlb"
  internal           = true
  load_balancer_type = "network"
  subnets            = local.island_front_door_subnet_ids
}

resource "aws_lb_target_group" "island_nlb_alb" {
  count    = var.existing_vpc_service_placement == "island" ? 1 : 0
  name     = "${local.name}-nlb-alb"
  port     = 443
  protocol = "TCP"
  # The ALB and NLB sit in the island VPC; an alb-type target group must be in the ALB's VPC.
  vpc_id             = aws_vpc.island[0].id
  target_type        = "alb"
  preserve_client_ip = "false"
  # Health check is HTTP 80, not 443: a 443 probe carries no valid Host header and gets the ALB's fixed 404. The port 80
  # listener answers 301, hence 200-399. The ALB security group admits port 80 from the front-door subnets only.
  health_check {
    protocol = "HTTP"
    port     = "80"
    path     = "/"
    matcher  = "200-399"
  }
}

resource "aws_lb_target_group_attachment" "island_nlb_alb" {
  count            = var.existing_vpc_service_placement == "island" ? 1 : 0
  target_group_arn = aws_lb_target_group.island_nlb_alb[0].arn
  target_id        = aws_lb.factory[0].arn
  port             = 443
  # The ALB must have its 443 listener before it can be registered as a target.
  depends_on = [aws_lb_listener.https]
}

resource "aws_lb_listener" "island_nlb_tcp" {
  count             = var.existing_vpc_service_placement == "island" ? 1 : 0
  load_balancer_arn = aws_lb.island_nlb[0].arn
  port              = 443
  protocol          = "TCP"
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.island_nlb_alb[0].arn
  }
}

# ---- safe cutover from the older two-tier landing zone ----------------------------------------------------------
# The older console_extra_hosts rule becomes the first front-door rule: one in-place update (hosts and priority), so
# its hosts are never without a rule. Dropping a rule from the configuration would otherwise delete it in parallel with
# creating its replacement, leaving its hosts on the default 404 for the gap.
moved {
  from = aws_lb_listener_rule.console_extra_hosts[0]
  to   = aws_lb_listener_rule.front_door["0"]
}

# The older console_route (factory-dashboard, priority 10) and control_plane_dummy (priority 99) rules are left in
# place, no longer managed, rather than deleted before the front door covers their hosts. They route to the same target
# groups as before. Remove them by hand after the apply (STATEFUL_RESOURCES.md, "Cutover clean-up"), and list their
# priorities in reserved_listener_priorities until then.
removed {
  from = aws_lb_listener_rule.console_route
  lifecycle {
    destroy = false
  }
}

removed {
  from = aws_lb_listener_rule.control_plane_dummy
  lifecycle {
    destroy = false
  }
}
