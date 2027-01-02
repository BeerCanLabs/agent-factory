# Rendered-size checks for IAM policies. AWS counts every inline policy on a role against one 10240-byte limit and
# rejects the apply with LimitExceeded, which a plan does not show. A managed policy has its own 6144-character limit.
# Plan-only, mocked providers, example values only.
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
  account_id      = "123456789012"
  ingress_mode    = "cidrs"
  ingress_cidrs   = ["192.0.2.0/24"]
  certificate_arn = "arn:aws:acm:us-example-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
  auth_hostname   = "auth.example.com"
  api_hostname    = "api.example.com"
}

override_resource {
  target          = aws_subnet.service[0]
  override_during = plan
  values          = { id = "subnet-svc-0" }
}

override_resource {
  target          = aws_cloudwatch_event_bus.factory
  override_during = plan
  values          = { arn = "arn:aws:events:us-example-1:123456789012:event-bus/example" }
}

override_resource {
  target          = aws_cloudwatch_log_group.factory
  override_during = plan
  values          = { arn = "arn:aws:logs:us-example-1:123456789012:log-group:/example" }
}

override_resource {
  target          = aws_ecs_cluster.factory
  override_during = plan
  values          = { arn = "arn:aws:ecs:us-example-1:123456789012:cluster/example" }
}

override_resource {
  target          = aws_efs_access_point.ledger
  override_during = plan
  values          = { arn = "arn:aws:elasticfilesystem:us-example-1:123456789012:access-point/fsap-example" }
}

override_resource {
  target          = aws_efs_file_system.ledger
  override_during = plan
  values          = { arn = "arn:aws:elasticfilesystem:us-example-1:123456789012:file-system/fs-example" }
}

override_resource {
  target          = aws_s3_bucket.config
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-config" }
}

override_resource {
  target          = aws_s3_bucket.ledger_worm
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-ledger" }
}

override_resource {
  target          = aws_s3_bucket.skill_packages
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-skills" }
}

override_resource {
  target          = aws_s3_bucket.data_exports
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-exports" }
}

override_resource {
  target          = aws_s3_bucket.mind
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-mind" }
}

override_resource {
  target          = aws_ecr_repository.dynamic_agents
  override_during = plan
  values          = { arn = "arn:aws:ecr:us-example-1:123456789012:repository/example" }
}

override_resource {
  target          = aws_iam_policy.agent_role_boundary
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:policy/example" }
}

override_resource {
  target          = aws_iam_role.accountant
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/example-accountant", id = "example-accountant" }
}

override_resource {
  target          = aws_iam_role.memory_access
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/example-memory-access", id = "example-memory-access" }
}

override_resource {
  target          = aws_iam_role.control_plane
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/example-control_plane", id = "example-control_plane" }
}

override_resource {
  target          = aws_iam_role.execution
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/example-execution", id = "example-execution" }
}

override_resource {
  target          = aws_iam_role.agent_execution
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/example-agent_execution", id = "example-agent_execution" }
}

override_resource {
  target          = aws_iam_role.codebuild
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/example-codebuild", id = "example-codebuild" }
}

override_resource {
  target          = aws_iam_role.codebuild_skill_checker
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/example-codebuild_skill_checker", id = "example-codebuild_skill_checker" }
}

override_resource {
  target          = aws_codebuild_project.factory_agent_builder
  override_during = plan
  values          = { arn = "arn:aws:codebuild:us-example-1:123456789012:project/example-factory_agent_builder" }
}

override_resource {
  target          = aws_codebuild_project.factory_skills_builder
  override_during = plan
  values          = { arn = "arn:aws:codebuild:us-example-1:123456789012:project/example-factory_skills_builder" }
}

override_resource {
  target          = aws_iam_role.agent
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/example-agent", id = "example-agent" }
}

override_resource {
  target          = aws_codebuild_project.factory_skill_checker
  override_during = plan
  values          = { arn = "arn:aws:codebuild:us-example-1:123456789012:project/example-factory_skill_checker" }
}

run "control_plane_paas_is_managed_and_attached" {
  command = plan

  assert {
    condition     = aws_iam_policy.control_plane_paas.name == "${local.name}-control-plane-paas-orchestration"
    error_message = "The paas orchestration policy must be a managed policy named for the environment."
  }

  assert {
    condition     = aws_iam_role_policy_attachment.control_plane_paas.role == aws_iam_role.control_plane.name
    error_message = "The managed policy must be attached to the control plane role."
  }
}

run "inline_policies_per_role_fit_the_shared_limit" {
  command = plan

  # Each assert sums every inline policy the role carries, because AWS applies one limit to the total. When a role
  # gains another aws_iam_role_policy, add its length to that role's sum below. The control plane role's only inline
  # policy is control-plane: the paas policy is managed.
  assert {
    condition     = sum([length(aws_iam_role_policy.control_plane.policy)]) <= 10240
    error_message = "Inline policies on the control plane role exceed 10240 bytes combined."
  }

  assert {
    condition     = sum([length(aws_iam_role_policy.execution_secrets.policy)]) <= 10240
    error_message = "Inline policies on the execution role exceed 10240 bytes combined."
  }

  assert {
    condition     = sum([length(aws_iam_role_policy.agent_execution_secrets.policy)]) <= 10240
    error_message = "Inline policies on the agent start-up role exceed 10240 bytes combined."
  }

  assert {
    condition     = sum([length(aws_iam_role_policy.memory_access.policy)]) <= 10240
    error_message = "Inline policies on the memory access role exceed 10240 bytes combined."
  }

  assert {
    condition     = sum([length(aws_iam_role_policy.accountant.policy)]) <= 10240
    error_message = "Inline policies on the accountant role exceed 10240 bytes combined."
  }

  assert {
    condition     = sum([length(aws_iam_role_policy.gatekeeper_egress.policy)]) <= 10240
    error_message = "Inline policies on the gatekeeper egress role exceed 10240 bytes combined."
  }

  assert {
    condition     = sum([length(aws_iam_role_policy.gatekeeper_ingress.policy)]) <= 10240
    error_message = "Inline policies on the gatekeeper ingress role exceed 10240 bytes combined."
  }

  assert {
    condition     = sum([length(aws_iam_role_policy.codebuild_policy.policy)]) <= 10240
    error_message = "Inline policies on the codebuild role exceed 10240 bytes combined."
  }

  assert {
    condition     = sum([length(aws_iam_role_policy.codebuild_skill_checker.policy)]) <= 10240
    error_message = "Inline policies on the skill checker role exceed 10240 bytes combined."
  }

  assert {
    condition     = alltrue([for k, p in aws_iam_role_policy.agent : sum([length(p.policy)]) <= 10240])
    error_message = "Inline policies on an agent role exceed 10240 bytes combined."
  }

  assert {
    condition     = length(aws_iam_policy.control_plane_paas.policy) <= 6144
    error_message = "The paas orchestration managed policy exceeds the 6144-character managed policy limit."
  }
}

run "flow_logs_inline_policy_fits_the_shared_limit" {
  command = plan

  variables {
    enable_flow_logs = true
  }

  override_resource {
    target          = aws_iam_role.flow_logs[0]
    override_during = plan
    values          = { arn = "arn:aws:iam::123456789012:role/example-flow-logs", id = "example-flow-logs" }
  }

  override_resource {
    target          = aws_cloudwatch_log_group.flow_logs[0]
    override_during = plan
    values          = { arn = "arn:aws:logs:us-example-1:123456789012:log-group:/vpc/example/flow-logs" }
  }

  assert {
    condition     = length(aws_iam_role_policy.flow_logs) == 1
    error_message = "The flow logs role policy must be rendered when enable_flow_logs is true."
  }

  assert {
    condition     = sum([for p in aws_iam_role_policy.flow_logs : length(p.policy)]) <= 10240
    error_message = "Inline policies on the flow logs role exceed 10240 bytes combined."
  }
}
