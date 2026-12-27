output "alb_dns_name" {
  description = "Point your certificate's DNS name (CNAME/alias) here. Empty when the public ALB is omitted (Cloudflare tunnel ingress)."
  value       = local.alb_enabled ? aws_lb.factory[0].dns_name : ""
}

output "ecr" {
  value = { for k, r in aws_ecr_repository.repo : k => r.repository_url }
}

output "cluster_name" {
  value = aws_ecs_cluster.factory.name
}

output "mind_bucket" {
  value = aws_s3_bucket.mind.bucket
}

output "ledger_worm_bucket" {
  value = aws_s3_bucket.ledger_worm.bucket
}

output "admin_token_secret" {
  description = "Break-glass admin bearer secret name in AWS Secrets Manager."
  value       = aws_secretsmanager_secret.generated["FACTORY_TOKEN"].name
}

output "provider_secrets" {
  description = "Gatekeeper-held keys. Supply them as platform credentials through the Keymaster; only the gatekeeper-egress can read them."
  value       = [for n in local.held_secret_names : "factory/${var.environment}/${n}"]
}

output "agent_task_families" {
  value = { for k, t in aws_ecs_task_definition.agent : k => t.family }
}

output "event_bus" {
  value = aws_cloudwatch_event_bus.factory.name
}

output "accountant_role_arn" {
  description = "The Accountant IAM role for Cost Explorer, ECS inventory, and the Data Export prefix."
  value       = aws_iam_role.accountant.arn
}

output "data_export_uri" {
  description = "S3 URI for the AWS Data Export (CSV, gzip, resource IDs, cost-allocation tags). The accountant reads this prefix only."
  value       = "s3://${aws_s3_bucket.data_exports.bucket}/exports"
}

output "cloudflare_access_aud" {
  description = "Generated Cloudflare Access root application audience tag (empty when cloudflare_zone_id is unset or placement is island)."
  value       = local.cloudflare_enabled ? cloudflare_zero_trust_access_application.factory[0].aud : ""
}

output "island_endpoint_dns_names" {
  description = "Island placement: DNS names of the operator-VPC interface endpoint to the island front door (empty otherwise). Operator DNS records point here."
  value       = var.existing_vpc_service_placement == "island" ? [for e in aws_vpc_endpoint.island_consumer[0].dns_entry : e.dns_name] : []
}

output "island_endpoint_service_name" {
  description = "Island placement: the endpoint service name (empty otherwise)."
  value       = var.existing_vpc_service_placement == "island" ? aws_vpc_endpoint_service.island[0].service_name : ""
}

output "cloudflare_tunnel_enabled" {
  description = "True when cloudflared runs as a sidecar on gatekeeper-ingress."
  value       = var.enable_cloudflare_tunnel
}

output "public_alb_enabled" {
  description = "True when the public Application Load Balancer is planned. False when enable_public_alb is false."
  value       = local.alb_enabled && var.existing_vpc_service_placement != "island"
}

output "vpc_endpoints_mode" {
  description = "Interface VPC endpoint mode for the factory-managed VPC: all or off."
  value       = var.vpc_endpoints_mode == "off" ? "minimal" : var.vpc_endpoints_mode
}

output "cloudflare_tunnel_token_secret_arn" {
  description = "Secrets Manager ARN the cloudflared sidecar reads. Empty when the tunnel is off. The installer writes the adopter-supplied token; this output never includes the token value."
  value       = var.cloudflare_tunnel_token_secret_arn
}

output "cloudflare_tunnel_origin" {
  description = "Stable origin the Cloudflare tunnel should use for factory, auth, and api. Cloud Map keeps this name valid across task restarts."
  value       = var.console_image != "" ? "http://console.${local.ns}:3000" : "http://control-plane.${local.ns}:8088"
}

output "setup_code_command" {
  description = "Run from a checkout of this repository with your own cloud credentials: issues the first-run setup code (add --reissue to replace one) and prints it once. Only its digest stays beside it."
  value       = "node scripts/issue-setup-code.mjs --deployment ${local.name} --environment ${var.environment} --region ${var.aws_region} --api-host ${var.api_hostname} --install terraform"
}
