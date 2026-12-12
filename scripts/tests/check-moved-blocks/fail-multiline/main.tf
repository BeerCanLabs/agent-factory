# existing_vpc_id appears on a continuation line only.
resource "aws_vpc" "multi" {
  count = (
    var.x
    && var.existing_vpc_id == null ? 1 : 0
  )
}
