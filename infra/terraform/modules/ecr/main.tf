variable "repositories" {
  type = list(string)
  default = [
    "fintech-wallet/api",
    "fintech-wallet/payout-worker",
    "fintech-wallet/webhook",
    "fintech-wallet/reconciliation",
    "fintech-wallet/nibss-simulator"
  ]
}

resource "aws_ecr_repository" "this" {
  for_each             = toset(var.repositories)
  name                 = each.value
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }
}

output "repository_urls" {
  value = { for k, v in aws_ecr_repository.this : k => v.repository_url }
}
