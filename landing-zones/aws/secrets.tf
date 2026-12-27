# K7 (GAP-486): the platform's own keys and tokens are made outside Terraform, so their values are never in its state. The
# installer creates them before the apply (packages/installer/src/service-keys.mjs) and passes their ARNs, or none: then the
# existing secrets are looked up by name. Without the installer, run that file first: README.md, "Platform keys".
locals {
  # ECHO_WEBHOOK_SECRET belongs to the example agent; the rest are the platform's (iam.tf, platform_secret_names).
  platform_keys = toset([
    "FACTORY_TOKEN",
    "GATEKEEPER_INGRESS_TOKEN",
    "FACTORY_RUN_TOKEN_KEY",
    "FACTORY_CALLBACK_SIGNING_KEY",
    "FACTORY_AS_SIGNING_KEY",
    "ECHO_WEBHOOK_SECRET",
  ])
  platform_key_arn = length(var.platform_key_secret_arns) > 0 ? var.platform_key_secret_arns : { for k, d in data.aws_secretsmanager_secret.platform_key : k => d.arn }
}

data "aws_secretsmanager_secret" "platform_key" {
  for_each = length(var.platform_key_secret_arns) > 0 ? toset([]) : local.platform_keys
  name     = "factory/${var.environment}/${each.key}"
}

# Earlier versions generated these here. They leave the state; the secrets and their values stay as they are. Rotate them
# afterwards, because older state versions still hold the old values.
removed {
  from = random_password.generated
  lifecycle {
    destroy = false
  }
}

removed {
  from = aws_secretsmanager_secret_version.generated
  lifecycle {
    destroy = false
  }
}

removed {
  from = aws_secretsmanager_secret.generated
  lifecycle {
    destroy = false
  }
}

# Gatekeeper-held keys (provider_secret_names) are owned by the Keymaster (§6.11 K1/K5), which creates and fills them
# through its write-only channel. The landing zone never creates them; iam.tf controls who may read them by name.
# Earlier versions created empty entries here; release them from state without deleting the secrets or their values.
removed {
  from = aws_secretsmanager_secret.provider
  lifecycle {
    destroy = false
  }
}

# E4: credentials of systems an admin adds at runtime live under one reserved prefix, so adding a system needs no
# Terraform change. The control plane writes them (write-only); only the gatekeeper-egress reads them (its existing
# allow on the factory prefix). iam.tf denies every other reader. The held-secret NAME list (held_secret_names) is
# unchanged; the prefix-aware check in code (gatekeeper-held.ts, E4-S3) holds anything under the prefix too.
locals {
  runtime_secret_prefix = "factory/${var.environment}/${var.runtime_secret_prefix}/"
  runtime_secret_arns   = "${local.secret_arn}/${var.runtime_secret_prefix}/*"
  # S1, E4-S3: the secrets an agent task definition may carry. Held names and anything under the reserved runtime prefix
  # (written in full, or relative to factory/<env>/ as "<prefix>/NAME") are skipped. The relative form is the prefix minus
  # factory/<env>/, the same rule as isUnderRuntimePrefix in gatekeeper-held.ts (var.runtime_secret_prefix is one segment).
  # AC4: with no prefix (blank), the prefix conditions are skipped, never matched against an empty string, so only the
  # held name list applies. (The variable's validation rejects blank today; this guard keeps the filter correct if that changes.)
  runtime_secret_prefix_set = trimspace(var.runtime_secret_prefix) != ""
  agent_container_secrets = {
    for k, a in var.agents : k => [
      for name in a.secrets : { name = name, valueFrom = "${local.secret_arn}/${name}" }
      if !contains(local.held_secret_names, name) && (!local.runtime_secret_prefix_set || !(startswith(name, local.runtime_secret_prefix) || startswith(name, "${var.runtime_secret_prefix}/")))
    ]
  }
  # The one new task-definition entry, shared by the control plane and the gatekeeper-egress.
  runtime_secret_prefix_env = { name = "FACTORY_RUNTIME_SECRET_PREFIX", value = local.runtime_secret_prefix }
  # The statements, as locals so the Terraform tests can read them at plan time (the rendered policies depend on
  # resource ARNs that are unknown until apply). iam.tf uses each one verbatim.
  runtime_secret_read_actions  = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"]
  runtime_secret_write_actions = ["secretsmanager:PutSecretValue", "secretsmanager:CreateSecret", "secretsmanager:DescribeSecret"]
  runtime_secret_statements = {
    # Control plane: write only, never read.
    control_plane_write = { Sid = "RuntimeSystemSecretsWriteOnly", Effect = "Allow", Action = local.runtime_secret_write_actions, Resource = local.runtime_secret_arns }
    control_plane_deny  = { Sid = "NeverReadRuntimeSecrets", Effect = "Deny", Action = local.runtime_secret_read_actions, Resource = local.runtime_secret_arns }
    # The Keymaster's allow on the factory secret wildcard, unchanged: write-only, scoped to factory/<env>/*. The reserved
    # prefix gets its own write-only grant above and an explicit read Deny, so no role but the gatekeeper-egress reads it.
    keymaster_agent_secrets = { Sid = "KeymasterAgentSecrets", Effect = "Allow", Action = ["secretsmanager:PutSecretValue", "secretsmanager:CreateSecret", "secretsmanager:DescribeSecret"], Resource = "${local.secret_arn}/*" }
    # Execution role and agent role boundary: neither reads nor creates under the prefix.
    execution_deny = { Sid = "NeverReadRuntimeSecrets", Effect = "Deny", Action = concat(local.runtime_secret_read_actions, ["secretsmanager:CreateSecret", "secretsmanager:PutSecretValue"]), Resource = local.runtime_secret_arns }
    boundary_deny  = { Sid = "NeverTouchRuntimeSecrets", Effect = "Deny", Action = concat(local.runtime_secret_read_actions, ["secretsmanager:CreateSecret", "secretsmanager:PutSecretValue"]), Resource = local.runtime_secret_arns }
  }
}
