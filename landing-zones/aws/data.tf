# Existing-VPC mode guard. The mode inputs exist but the mode is not functional yet; this fails any plan that sets
# existing_vpc_id unless existing_vpc_preview = true. Removed in the final functional phase.
resource "terraform_data" "existing_vpc_guard" {
  lifecycle {
    precondition {
      condition     = var.existing_vpc_id == null || var.existing_vpc_preview
      error_message = "Existing-VPC mode not yet supported: existing_vpc_id is set but the mode is not complete. Unset existing_vpc_id."
    }
  }
}
