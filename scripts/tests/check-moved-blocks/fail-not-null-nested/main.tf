# != null form whose else branch is not exactly 0: count is 2 in default mode.
resource "aws_vpc" "notnull" {
  count = var.existing_vpc_id != null ? 1 : var.x ? 2 : 0
}
