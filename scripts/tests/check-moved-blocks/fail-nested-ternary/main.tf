# Leading ternary: count is 1 in default mode when var.a is true.
resource "aws_vpc" "nested" {
  count = var.a ? 1 : var.existing_vpc_id == null ? 0 : 1
}
