resource "aws_vpc" "oneline" { count = var.existing_vpc_id == null ? 1 : 0 }

moved {
  from = aws_vpc.oneline
  to   = aws_vpc.oneline[0]
}

# Exempt form on one line: 0 in default mode.
resource "aws_subnet" "existing_only" { count = var.existing_vpc_id == null ? 0 : 1 }
