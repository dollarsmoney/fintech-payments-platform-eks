# ADR-0001: Phase 1 Foundations for NIP-Style Wallet

- **Status:** Proposed (awaiting Phase 1 approval)
- **Date:** 2026-12-22

## Context

We are building a learning fintech wallet in a TypeScript monorepo modeled on NIP-style instant transfers, targeting AWS (EKS, RDS PostgreSQL, ElastiCache Redis, MSK, ECR, Secrets Manager, ALB + WAF, NAT Gateway with fixed egress IP). We do not have access to the private NIBSS specification.

## Decisions

1. **Integer kobo only:** All money values are integers representing kobo (`₦1.00 = 100 kobo`). Floating-point types are prohibited to avoid rounding drift.
2. **Append-only double-entry PostgreSQL ledger:** Every balance change is recorded as a balanced set of `DEBIT`/`CREDIT` entries summing to zero per transaction per currency. Rows are never updated or deleted; corrections use reversal transactions.
3. **Hold-then-settle / release model:** Outbound transfers first move funds from `available` to `pending`. Only a confirmed outcome moves funds from `pending` to `clearing` (settle) or back to `available` (release).
4. **Timeout means unknown:** Network timeouts leave the hold intact and move the transfer to `PENDING_UNKNOWN` for status query (`queryStatus`). We never auto-refund on timeout.
5. **Idempotency everywhere:** API mutations require `Idempotency-Key`; Kafka consumers track processed `event_id`; webhooks deduplicate by `(rail_reference, event_type)`; payout calls pass a deterministic `client_reference`.
6. **Transactional outbox + DLT:** PostgreSQL state changes and outbound Kafka events commit in one database transaction. Failed Kafka messages that exceed retry policy route to a dead-letter topic (DLT).
7. **Replaceable `RailAdapter` interface:** `nibss-simulator` sits behind `packages/rail-adapter` so a real sponsor bank or payment provider can replace it later. We do not claim the simulator matches the private NIP specification.
8. **Ingress via AWS ALB + WAF (not `ingress-nginx`):** The community `ingress-nginx` controller is retired; EKS ingress uses AWS Load Balancer Controller with ALB and AWS WAF.
9. **Terraform vs. ArgoCD split:** Terraform manages AWS and cluster foundations; ArgoCD manages application deployment via Helm charts.

## Consequences

- Slightly more upfront schema and state-machine rigor than a naive `balance -= amount` table.
- Eliminates classic fintech bugs: double spends, lost updates under concurrency, phantom refunds on timeouts, and silent ledger/Kafka divergence.
- Mirrors how real payment wallets handle settlement and reconciliation behind a sponsor bank or switch.
