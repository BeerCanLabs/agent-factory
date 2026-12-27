# DESIGN_AUTHORITY.md §6.8 L4: an agent build can write only the agent image repository. Plan-only, mocked providers,
# example values only. The rendered policies depend on ARNs that are unknown until apply, so the tests read the locals
# codebuild.tf puts in them verbatim, and check that it does.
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
  aws_region      = "us-example-1"

  agent_source_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:example"
}

override_resource {
  target          = aws_subnet.service[0]
  override_during = plan
  values          = { id = "subnet-svc-0" }
}

run "push_only_the_agent_image" {
  command = plan

  assert {
    condition = alltrue([
      for s in local.agent_image_push_statements : try(tostring(s.Resource), "") == local.dynamic_agents_repository_arn || s.Action == ["ecr:GetAuthorizationToken"] || (
        length([for a in s.Action : a if contains(["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:BatchDeleteImage"], a)]) == 0
      )
    ])
    error_message = "an image write must name the agent image repository, and no other"
  }
  assert {
    condition     = length([for s in local.agent_image_push_statements : s if contains(s.Action, "ecr:PutImage")]) == 1
    error_message = "exactly one statement grants a push"
  }
  assert {
    condition     = local.dynamic_agents_repository_arn == "arn:aws:ecr:us-example-1:123456789012:repository/factory-dynamic-agents"
    error_message = "the push target is factory-dynamic-agents"
  }
  assert {
    condition     = !strcontains(jsonencode(local.agent_image_push_statements), "BatchDeleteImage")
    error_message = "a build never deletes an image, so it cannot replace a published tag"
  }
  assert {
    condition     = length(regexall("ecr:PutImage", file("${path.module}/codebuild.tf"))) == 1 && strcontains(file("${path.module}/codebuild.tf"), "local.agent_image_push_statements")
    error_message = "codebuild.tf grants a push in one place, the local the roles use"
  }
}

run "the_sandbox_only_writes_its_log" {
  command = plan

  assert {
    condition     = length(local.sandbox_build_statements) == 1 && toset(local.sandbox_build_statements[0].Action) == toset(["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"])
    error_message = "a build that runs submitted code may write its log and nothing else (L3)"
  }
  assert {
    condition     = alltrue([for r in local.sandbox_build_statements[0].Resource : can(regex("^arn:aws:logs:us-example-1:123456789012:log-group:/aws/codebuild/factory-(agent-builder|skill-tester)(:\\*)?$", r))])
    error_message = "the sandbox writes only the logs of its own two projects"
  }
}

run "the_control_plane_derives_the_handoff_bucket" {
  command = plan

  override_resource {
    target          = aws_s3_bucket.mind
    override_during = plan
    values          = { bucket = "agent-factory-mind-prod-abcd1234" }
  }

  assert {
    condition     = replace("agent-factory-mind-prod-abcd1234", "-mind-", "-build-handoff-") == "agent-factory-build-handoff-prod-abcd1234" && strcontains(file("${path.module}/codebuild.tf"), "replace(aws_s3_bucket.mind.bucket, \"-mind-\", \"-build-handoff-\")")
    error_message = "the bucket is named after the mind bucket (packages/property-manager/src/aws/handoff.ts handoffBucket)"
  }
}
