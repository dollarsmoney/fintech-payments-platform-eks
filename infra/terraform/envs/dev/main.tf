terraform {
  required_version = ">= 1.6.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.70"
    }
    tls = {
      source  = "hashicorp/tls"
      version = "~> 4.0"
    }
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project     = "fintech-wallet"
      Environment = var.env
      ManagedBy   = "terraform"
    }
  }
}

variable "aws_region" {
  type    = string
  default = "eu-west-1"
}

variable "env" {
  type    = string
  default = "dev"
}

variable "enable_msk" {
  description = "Set to true only on paid AWS accounts with MSK enabled. When false, run Redpanda/Kafka in EKS."
  type        = bool
  default     = false
}

locals {
  name = "fintech-wallet-${var.env}"
}

module "vpc" {
  source       = "../../modules/vpc"
  name         = local.name
  cluster_name = local.name
}

module "eks" {
  source             = "../../modules/eks"
  cluster_name       = local.name
  vpc_id             = module.vpc.vpc_id
  private_subnet_ids = module.vpc.private_subnet_ids
}

module "rds" {
  source                = "../../modules/rds"
  name                  = local.name
  vpc_id                = module.vpc.vpc_id
  private_subnet_ids    = module.vpc.private_subnet_ids
  eks_security_group_id = module.eks.cluster_security_group_id
}

module "redis" {
  source                = "../../modules/redis"
  name                  = local.name
  vpc_id                = module.vpc.vpc_id
  private_subnet_ids    = module.vpc.private_subnet_ids
  eks_security_group_id = module.eks.cluster_security_group_id
}

module "kafka" {
  count                 = var.enable_msk ? 1 : 0
  source                = "../../modules/kafka"
  name                  = local.name
  vpc_id                = module.vpc.vpc_id
  private_subnet_ids    = module.vpc.private_subnet_ids
  eks_security_group_id = module.eks.cluster_security_group_id
}

module "ecr" {
  source = "../../modules/ecr"
}

# App secret container (values populated manually / via pipeline, never committed to Git)
resource "aws_secretsmanager_secret" "app" {
  name = "${local.name}/runtime"
}

module "iam" {
  source            = "../../modules/iam"
  name              = local.name
  oidc_provider_arn = module.eks.oidc_provider_arn
  oidc_issuer_url   = module.eks.oidc_issuer_url
  secret_arns       = [aws_secretsmanager_secret.app.arn, module.rds.master_user_secret_arn]
}

# AWS WAFv2 WebACL attached to the ALB created by AWS Load Balancer Controller
resource "aws_wafv2_web_acl" "alb" {
  name  = "${local.name}-alb-waf"
  scope = "REGIONAL"

  default_action {
    allow {}
  }

  rule {
    name     = "AWSManagedRulesCommonRuleSet"
    priority = 1
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${local.name}-common-rules"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${local.name}-alb-waf"
    sampled_requests_enabled   = true
  }
}

output "nat_egress_ip" {
  value = module.vpc.nat_egress_ip
}

output "eks_cluster_name" {
  value = module.eks.cluster_name
}

output "eks_cluster_endpoint" {
  value = module.eks.cluster_endpoint
}

output "rds_endpoint" {
  value = module.rds.endpoint
}

output "rds_master_secret_arn" {
  value = module.rds.master_user_secret_arn
}

output "redis_endpoint" {
  value = module.redis.primary_endpoint_address
}

output "msk_bootstrap_brokers_tls" {
  value = var.enable_msk ? module.kafka[0].bootstrap_brokers_tls : "redpanda.fintech-wallet.svc.cluster.local:9092"
}

output "ecr_repository_urls" {
  value = module.ecr.repository_urls
}

output "wallet_pods_role_arn" {
  value = module.iam.wallet_pods_role_arn
}

output "waf_acl_arn" {
  value = aws_wafv2_web_acl.alb.arn
}
