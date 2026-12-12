resource "aws_vpc" "factory" {
  count      = var.existing_vpc_id == null ? 1 : 0
  cidr_block = "10.0.0.0/16"
}
