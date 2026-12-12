# Count is 1 in default mode (existing_vpc_id null, var.x true): must not be exempt.
resource "aws_vpc" "loose" {
  count = var.existing_vpc_id == null && var.x ? 0 : 1
}
