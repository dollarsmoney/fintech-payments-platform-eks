# System Architecture — Fintech Wallet (NIP-Style Transfers)

> **Disclaimer:** We do not have access to the private NIBSS Instant Payment (NIP) specification. `nibss-simulator` is a learning simulator that models common instant-payment behaviors (name enquiry, transfer, status query, settlement files, failures, timeouts, duplicates, and late reversals) behind a replaceable `RailAdapter` interface. It does **not** claim to match the real private NIP wire format, encryption, or certification requirements.

## 1. Plain-Language Mental Model

A fintech wallet does not "move a coin" across the internet. Every institution keeps its own **ledger** (its source of truth for balances), and payments happen by exchanging **signed instructions** over a payment rail:

1. **Name Enquiry:** The sender asks "who owns account `X` at bank `Y`?" before sending money.
2. **Hold (not a blind final debit):** Before calling the outside world, our wallet reserves the funds inside our own double-entry ledger so the user cannot spend the same kobo twice.
3. **Outbox & Async Dispatch:** We save the transfer request *and* an event to send it in the **same PostgreSQL transaction**. A relay publishes that event to Kafka, and `payout-worker` calls the rail adapter.
4. **Rail Routing:** The switch/simulator routes the instruction to the receiving bank. It never edits either party's ledger directly.
5. **Outcome & Reconciliation:** The receiving bank credits its customer and responds. Later, settlement files let us verify our ledger against the simulator's record and catch anything missing, duplicated, or reversed late.

Because a real fintech wallet is typically not a licensed bank with direct NIBSS access, it integrates through a **sponsor bank or payment provider**. The `RailAdapter` interface in `packages/rail-adapter` isolates all rail-specific code so `nibss-simulator` can be swapped out later without changing the core ledger or API.

## 2. Services & Responsibilities

| Service | Location | Responsibility | Primary Data Store |
| :--- | :--- | :--- | :--- |
| `api` | `apps/api` | External REST API for accounts, balances, name enquiry, and transfer initiation. Enforces `Idempotency-Key` headers. | Reads/writes via `ledger` DB schema (and Redis for short-lived caching/rate limits). |
| `ledger` | `apps/ledger` | Append-only, double-entry PostgreSQL ledger service/domain. Creates balanced journal entries, enforces non-negative customer balances, and holds/releases funds. | PostgreSQL (source of truth). |
| `payout-worker` | `apps/payout-worker` | Consumes transfer-requested events from Kafka, calls the `RailAdapter` (`nibss-simulator`), handles retries/timeouts, and runs status queries for unknown outcomes. Routes poison messages to a dead-letter topic (DLT). | PostgreSQL (idempotency & attempt state) + Kafka consumer offsets. |
| `webhook` | `apps/webhook` | Receives asynchronous transfer outcome notifications (success, failure, late reversal) from the simulator/provider, verifies idempotency, and triggers ledger finalization or reversal. | PostgreSQL (webhook inbox/dedup table). |
| `reconciliation` | `apps/reconciliation` | Ingests the simulator's settlement file, compares it against our ledger entries for the same window, classifies mismatches, and emits a report/alert. | PostgreSQL (`reconciliation_runs`, `reconciliation_mismatches`). |
| `nibss-simulator` | `apps/nibss-simulator` | Simulates a payment switch plus a mock receiving bank. Exposes name enquiry, transfer, status query, webhook callbacks, and settlement file generation with configurable fault modes (`success`, `failure`, `timeout`, `duplicate`, `late_reversal`). | Its own PostgreSQL schema or isolated SQLite/Postgres DB (never shares tables with our wallet ledger). |

### Shared Packages

| Package | Location | Purpose |
| :--- | :--- | :--- |
| `types` | `packages/types` | Shared domain types, integer `Kobo` branded type, error codes, and status enums. |
| `db` | `packages/db` | PostgreSQL connection helpers, migrations, transaction wrappers, and outbox helper. |
| `events` | `packages/events` | Kafka topic names, versioned event schemas, producer/consumer helpers, and DLT routing. |
| `rail-adapter` | `packages/rail-adapter` | `RailAdapter` interface (`nameEnquiry`, `initiateTransfer`, `queryStatus`, `fetchSettlementFile`) plus the `NibssSimulatorAdapter` implementation. |

## 3. High-Level Component Diagram

```mermaid
flowchart LR
    Client["Client / App"] -->|HTTPS + Idempotency-Key| ALB["AWS ALB + WAF"]
    ALB --> API["api"]

    API --> Redis["Redis (Cache / Rate Limit)"]
    API --> Ledger["ledger (PostgreSQL)"]
    Ledger --> Outbox["Outbox Table (same DB tx)"]
    Outbox --> Relay["Outbox Relay"]
    Relay --> Kafka["Kafka / Redpanda (local) | MSK (AWS)"]

    Kafka --> Worker["payout-worker"]
    Kafka -.->|Poison messages| DLT["Kafka DLT"]

    Worker --> Adapter["RailAdapter Interface"]
    Adapter --> Sim["nibss-simulator + Mock Receiving Bank"]

    Sim -->|Async Outcome / Late Reversal| Webhook["webhook"]
    Webhook --> Ledger

    Sim -->|Settlement File| Recon["reconciliation"]
    Recon --> Ledger
    Recon --> Report["Mismatch Report / Metrics"]

    Worker --> Ledger
```

## 4. Reliability Rules (Built Into the Architecture)

1. **Integer Kobo Only:** Every monetary value is stored and passed as an integer (`BIGINT` in PostgreSQL, `bigint` or safe integer validation in TypeScript) representing **kobo** (`₦1.00 = 100 kobo`). Floating-point numbers are banned for money.
2. **Append-Only Double-Entry Ledger:** Ledger rows (`ledger_entries`) are never `UPDATE`d or `DELETE`d (enforced by database permissions/triggers). Mistakes or failures are corrected only with new compensating **reversal** transactions.
3. **Zero-Sum Per Transaction Per Currency:** For every `ledger_transaction` and `currency`, the sum of debits equals the sum of credits (`Σ(signed amounts) = 0`).
4. **Idempotency Everywhere:**
   - HTTP API requires an `Idempotency-Key` header on state-changing requests (stored with request hash and response).
   - Kafka consumers record processed `event_id` values in the same transaction as their state changes.
   - `webhook` deduplicates by `(provider, event_id)` or `(rail_reference, event_type)`.
   - `payout-worker` sends a deterministic `client_reference` to the rail adapter so retries never trigger a second payout.
5. **Transactional Outbox + DLT:** We never write to PostgreSQL and publish to Kafka as two uncoordinated steps. Instead, the domain change and the outbox event commit together in one PostgreSQL transaction. A relay publishes pending outbox rows to Kafka and marks them published. Messages that repeatedly fail processing go to a dead-letter topic (DLT) for inspection and replay.
6. **Timeout Means Unknown:** If a transfer call times out or returns a network error, we **keep the hold** on the sender's balance, mark the transfer `PENDING_UNKNOWN`, and run status queries (`queryStatus`). We **never** auto-refund on timeout.

## 5. Planned Repository Layout

```text
apps/
  api/
  ledger/
  payout-worker/
  webhook/
  reconciliation/
  nibss-simulator/
packages/
  types/
  db/
  events/
  rail-adapter/
infra/
  terraform/
    modules/         # vpc, eks, rds, redis, kafka, ecr, iam
    envs/dev/
deploy/
  helm/
  argocd/
.github/
  workflows/
docs/
  architecture.md
  money-flow.md
  decisions/
  runbooks/
docker-compose.yml
```

## 6. Target AWS Architecture

Terraform provisions AWS infrastructure and core cluster foundations. **ArgoCD** deploys the application services via Helm charts.

```mermaid
flowchart TB
    Internet["Internet / Clients"] --> WAF["AWS WAF"]
    WAF --> ALB["Application Load Balancer (AWS Load Balancer Controller)"]

    subgraph VPC["VPC (Public + Private Subnets)"]
        subgraph Pub["Public Subnets"]
            ALB
            NAT["NAT Gateway (Fixed Elastic IP for egress)"]
        end

        subgraph Priv["Private Subnets"]
            subgraph EKS["Amazon EKS"]
                Pods["Wallet Pods (api, payout-worker, webhook, reconciliation, nibss-simulator)"]
            end
            RDS["RDS PostgreSQL (Ledger & Service Schemas)"]
            Redis["ElastiCache Redis"]
            MSK["Amazon MSK (Kafka)"]
        end
    end

    Pods --> RDS
    Pods --> Redis
    Pods --> MSK
    Pods -->|Outbound via Fixed Egress IP| NAT
    NAT --> ExternalRail["Future External Sponsor Bank / Rail"]

    GHCR["GitHub Container Registry"] -.->|Container Images| EKS
    SM["AWS Secrets Manager"] -.->|DB/Kafka Secrets via IAM| Pods
    IAM["IAM Roles for Pods (IRSA / EKS Pod Identity)"] -.-> Pods
```

Key AWS design choices:
- **No retired community `ingress-nginx` controller.** Ingress uses AWS Load Balancer Controller managing an **ALB with AWS WAF** attached.
- **Fixed egress IP** via a NAT Gateway with an Elastic IP, because real payment rails and sponsor banks almost always require IP allowlisting.
- **Least-privilege IAM roles for pods** (IRSA / EKS Pod Identity) so pods access Secrets Manager without static AWS access keys.
- **Secrets Manager** holds runtime credentials; no secrets are committed to Git.
- **GitOps split:** Terraform manages VPC, EKS, RDS, Redis, MSK, ECR, IAM, Secrets Manager, and ALB/WAF prerequisites; ArgoCD manages deploying and syncing our Helm charts into EKS.

## 7. Delivery Phases

1. **Phase 1 (Current):** Architecture document, money-flow sequence diagrams (including failure cases), and foundational ADRs.
2. **Phase 2:** Double-entry PostgreSQL ledger and tests (insufficient funds, duplicates, concurrent transfers, balance invariants).
3. **Phase 3:** End-to-end transfer flow with `api`, `payout-worker`, `webhook`, `nibss-simulator`, Docker Compose, and Redpanda.
4. **Phase 4:** Reconciliation service comparing ledger vs. settlement file.
5. **Phase 5:** Dockerfiles, GitHub Actions CI, and Helm charts.
6. **Phase 6:** Terraform (with cost estimate before any `apply`) and ArgoCD applications.
7. **Phase 7:** Prometheus/Grafana monitoring, alerts, and operational runbooks.
