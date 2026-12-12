# Single-line blocks are valid HCL; the gate on the opening line must still be seen.
resource "aws_vpc" "oneline" { count = var.existing_vpc_id == null ? 1 : 0 }

locals { gated = var.existing_vpc_id == null ? 1 : 0 }

resource "aws_subnet" "viaOnelineLocal" { count = local.gated }
