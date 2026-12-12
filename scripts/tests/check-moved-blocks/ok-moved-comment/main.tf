# Gated resources with moved blocks; trailing comments on from must not matter; local-gated and multi-line gated covered.
locals {
  create = var.existing_vpc_id == null ? 1 : 0
}
resource "aws_vpc" "viaLocal" {
  count = local.create
}
resource "aws_vpc" "multi" {
  count = (
    var.x
    && var.existing_vpc_id == null ? 1 : 0
  )
}
moved {
  from = aws_vpc.viaLocal # legacy address
  to   = aws_vpc.viaLocal[0]
}
moved {
  from = aws_vpc.multi // legacy address
  to   = aws_vpc.multi[0]
}
