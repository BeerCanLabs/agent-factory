# Count goes through a local derived from existing_vpc_id (transitively); no moved block.
locals {
  base   = var.existing_vpc_id == null
  create = local.base ? 1 : 0
}
resource "aws_vpc" "viaLocal" {
  count = local.create
}
