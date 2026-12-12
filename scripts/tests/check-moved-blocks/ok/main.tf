resource "aws_vpc" "factory" {
  count      = var.existing_vpc_id == null ? 1 : 0
  cidr_block = "10.0.0.0/16"
}

moved {
  from = aws_vpc.factory
  to   = aws_vpc.factory[0]
}

# Existing-mode-only: no prior default-mode state, so no moved block is needed.
data "aws_vpc" "existing" {
  count = var.existing_vpc_id == null ? 0 : 1
}

resource "terraform_data" "existing_check" {
  count = var.existing_vpc_id == null ? 0 : 1
}
