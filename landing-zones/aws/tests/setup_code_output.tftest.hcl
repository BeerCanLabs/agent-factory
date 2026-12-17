# E3-S3 (#1149): the setup_code_command output. Mocked providers, example values only; plan only, no credentials.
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
  environment     = "stage"
}

override_resource {
  target          = aws_subnet.service[0]
  override_during = plan
  values          = { id = "subnet-svc-0" }
}

run "setup_code_command_output" {
  command = plan

  assert {
    condition     = startswith(output.setup_code_command, "node scripts/issue-setup-code.mjs --deployment factory-stage ")
    error_message = "the output is a runnable command naming the deployment"
  }
  assert {
    condition     = !strcontains(output.setup_code_command, "SETUP_CODE") && !strcontains(output.setup_code_command, "arn:") && !strcontains(output.setup_code_command, "123456789012")
    error_message = "the output holds no secret value, ARN or account id"
  }
}
