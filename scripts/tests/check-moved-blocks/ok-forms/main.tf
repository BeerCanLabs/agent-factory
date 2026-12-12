# Exempt forms (0 in default mode, so no prior state), including a multi-line one and the != null form.
resource "aws_vpc" "a" {
  count = var.existing_vpc_id == null ? 0 : 1
}
resource "aws_vpc" "b" {
  count = var.existing_vpc_id == null || var.y == null ? 0 : 1
}
resource "aws_vpc" "c" {
  count = var.existing_vpc_id == null ? 0 : (
    length(var.ids)
  )
}
resource "aws_vpc" "d" {
  count = var.existing_vpc_id != null ? 1 : 0
}
resource "aws_vpc" "e" {
  count = var.x ? 1 : 0 # no existing_vpc_id: not this checker's concern
}
