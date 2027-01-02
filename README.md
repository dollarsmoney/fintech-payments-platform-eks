# Fintech Payments Platform on EKS

[![CI](https://github.com/dollarsmoney/fintech-payments-platform-eks/actions/workflows/ci.yml/badge.svg)](https://github.com/dollarsmoney/fintech-payments-platform-eks/actions/workflows/ci.yml)

An instant bank transfer simulator, modelled on Nigeria's NIP transfers and built as event-driven TypeScript microservices. It covers the full path from application code to cloud: a double-entry ledger, Kafka messaging, container images, CI, and infrastructure as code for AWS EKS.

> This is a learning project. The payment rail is simulated, no real money moves, and it is not based on the private NIBSS specification.

## Architecture

```mermaid
flowchart LR
    Client -->|Idempotency-Key| API[api]
    API --> DB[(PostgreSQL<br/>ledger + outbox)]
    DB -->|outbox relay| Kafka[[Kafka / Redpanda]]
    Kafka --> Worker[payout-worker]
    Worker --> Sim[nibss-simulator]
    Worker --> DB
    Sim -->|callbacks| Webhook[webhook]
    Webhook --> DB
    Sim -->|settlement file| Recon[reconciliation]
    Recon --> DB
```

| Service | What it does |
| :--- | :--- |
| `api` | Accounts, balances, name enquiry and transfers |
| `payout-worker` | Publishes outbox events, sends payouts to the rail, and follows up on unknown outcomes |
| `webhook` | Receives payment results and late reversals |
| `reconciliation` | Compares the ledger with the rail's settlement file and reports mismatches |
| `nibss-simulator` | Simulated payment switch and receiving bank, with failure, timeout, duplicate and late-reversal modes |

`apps/ledger` is a shared library that holds the double-entry accounting logic.

## Engineering highlights

- **Money is never a float.** Amounts are integer kobo, and database triggers keep the ledger balanced and append-only.
- **A timeout is not a failure.** The customer's funds stay on hold until the rail confirms the result, which prevents paying out twice.
- **Duplicates are expected.** API requests, Kafka events and webhooks are all deduplicated.
- **Transactional outbox.** A transfer and its event are saved in one database transaction, so neither exists without the other.

## DevOps

| Area | Implementation |
| :--- | :--- |
| Containers | One multi-stage Dockerfile per service, running as a non-root user with no package managers in the final image |
| CI | GitHub Actions: typecheck, tests, Helm lint, and image builds pushed to GHCR from `main` |
| Image scanning | Trivy scans every image, and fixable high or critical vulnerabilities block publishing |
| Dynamic testing | OWASP ZAP scans the API while it runs from its Docker image |
| Code analysis | SonarQube workflow, active once a `SONAR_TOKEN` secret is set |
| Infrastructure | Terraform modules for VPC, EKS, RDS, ElastiCache, MSK (optional), IAM roles for pods, and WAF |
| Delivery | Helm chart and an Argo CD application for GitOps |

## Run it locally

Requires Node.js 20+, pnpm 9 and Docker.

```bash
pnpm install && pnpm build
docker compose up -d
docker exec fintech-redpanda rpk topic create transfers.requested transfers.requested.dlt

cp .env.example .env
set -a; source .env; set +a

node apps/nibss-simulator/dist/server.js &
node apps/webhook/dist/server.js &
node apps/reconciliation/dist/server.js &
node apps/payout-worker/dist/main.js &
node apps/api/dist/server.js &
```

Create an account, then send ₦5,000 (500,000 kobo):

```bash
curl -X POST localhost:4000/accounts -H 'content-type: application/json' \
  -d '{"customerId":"ada","initialDepositKobo":"1000000"}'

curl -X POST localhost:4000/transfers -H 'content-type: application/json' \
  -H 'Idempotency-Key: demo-1' \
  -d '{"customerId":"ada","destinationBankCode":"044","destinationAccountNumber":"0123456789","destinationAccountName":"Bola Ade","amountKobo":"500000"}'

curl localhost:4000/accounts/ada/balance
curl -X POST localhost:4030/reconciliation/run
```

Run the tests with `pnpm test`.

To build a single image: `docker build -f apps/api/Dockerfile -t api .`

## Current limitations

- The API has no authentication, and webhook signatures are not verified yet.
- The AWS environment is not running. Deploying it means filling in the account-specific values in `deploy/argocd`, and providing Kafka and the runtime secret in the cluster.
- Monitoring with Prometheus and Grafana is planned.

## Documentation

- [Architecture](docs/architecture.md)
- [Money flow and failure cases](docs/money-flow.md)
- [API specification](docs/openapi.yaml)
- [Design decisions](docs/decisions/0001-phase1-foundations.md)
