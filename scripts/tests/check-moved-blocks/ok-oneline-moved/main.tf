# Parser fixture: the moved "from" is read from a single-line moved block.
resource "aws_vpc" "oneline" { count = var.existing_vpc_id == null ? 1 : 0 }

moved { from = aws_vpc.oneline }
