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
