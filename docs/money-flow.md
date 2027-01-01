# Money Flow & Sequence Diagrams

This document explains how money moves inside our wallet in plain language, shows the double-entry bookkeeping entries behind each state change, and diagrams both the happy path and every required failure case.

## 1. Chart of Accounts (Simplified)

Every balance is derived from immutable entries in `ledger_entries`, grouped by currency (`NGN`) and stored in **integer kobo** (`₦1.00 = 100 kobo`).

| Account Code | Type | Plain-Language Meaning |
| :--- | :--- | :--- |
| `customer:<id>:available` | Liability | Money Ada (or another customer) is allowed to spend right now. (From the wallet's point of view, customer deposits are money we owe the customer.) |
| `customer:<id>:pending` | Liability | Money reserved for Ada's in-flight transfer. She cannot spend it again, and we have not yet finalized it as gone. |
| `clearing:nip_outbound` | Asset / Clearing | Tracks outbound transfers awaiting settlement with the payment rail / sponsor bank. |
| `settlement:nibss_pool` | Asset | Our settled position with the rail / sponsor bank (reconciled against settlement files). |

> **Sign convention:** We represent each entry with an explicit `direction` (`DEBIT` or `CREDIT`) and a positive integer `amount_kobo > 0`. For every transaction and currency, `SUM(debits) == SUM(credits)`.

Example: Ada sends `₦5,000.00` (`500000` kobo) to Bola:

1. **Step A — Place Hold (`TRANSFER_HOLD`):**
   - `DEBIT` `customer:ada:available` — `500000` kobo (reduces Ada's spendable balance)
   - `CREDIT` `customer:ada:pending` — `500000` kobo (locks the amount in Ada's pending bucket)
   - Net sum: `500000 - 500000 = 0`

2. **Step B1 — Confirmed Success (`TRANSFER_SETTLE`):**
   - `DEBIT` `customer:ada:pending` — `500000` kobo (clears the hold)
   - `CREDIT` `clearing:nip_outbound` — `500000` kobo (records what we owe the rail/sponsor bank in settlement)
   - Net sum: `500000 - 500000 = 0`

3. **Step B2 — Confirmed Failure (`TRANSFER_RELEASE`):**
   - `DEBIT` `customer:ada:pending` — `500000` kobo (clears the hold)
   - `CREDIT` `customer:ada:available` — `500000` kobo (returns the spendable funds to Ada)
   - Net sum: `500000 - 500000 = 0`
   - Notice we never `DELETE` or `UPDATE` Step A. We append a new reversal transaction.

4. **Step C — Late Reversal After Prior Success (`TRANSFER_LATE_REVERSAL`):**
   - `DEBIT` `clearing:nip_outbound` — `500000` kobo (reverses the outbound settlement claim)
   - `CREDIT` `customer:ada:available` — `500000` kobo (credits Ada back)
   - Net sum: `500000 - 500000 = 0`

---

## 2. Happy Path (Name Enquiry → Hold → Payout → Settle)

```mermaid
sequenceDiagram
    autonumber
    actor Ada as Ada (Sender)
    participant API as api
    participant Ledger as ledger (PostgreSQL)
    participant Outbox as Outbox Relay
    participant Kafka as Kafka / Redpanda
    participant Worker as payout-worker
    participant Sim as nibss-simulator
    participant Bank as Mock Receiving Bank
    participant Webhook as webhook

    Ada->>API: GET /name-enquiry (bankCode, accountNumber)
    API->>Sim: nameEnquiry() via RailAdapter
    Sim->>Bank: Lookup account holder
    Bank-->>Sim: "Bola Ade"
    Sim-->>API: Account Name: "Bola Ade"
    API-->>Ada: Confirm recipient "Bola Ade"

    Ada->>API: POST /transfers (amountKobo: 500000, Idempotency-Key: k1)
    API->>Ledger: BEGIN TX: check idempotency key + available balance
    Ledger-->>API: Balance sufficient; insert TRANSFER_HOLD + transfer(PENDING) + outbox event
    Note over Ledger: COMMIT (atomic: ledger + transfer + outbox)
    API-->>Ada: 202 Accepted (transferId, status: PENDING)

    Outbox->>Kafka: Publish transfer.requested (event_id)
    Kafka->>Worker: Deliver transfer.requested
    Worker->>Sim: initiateTransfer(clientRef, amountKobo: 500000)
    Sim->>Bank: Credit Bola's ledger (+500000 kobo)
    Bank-->>Sim: 00 Approved
    Sim-->>Worker: SUCCESS (railRef)

    par Sync Response or Async Webhook
        Worker->>Ledger: BEGIN TX: record TRANSFER_SETTLE + mark SUCCEEDED
    and Optional Async Callback
        Sim->>Webhook: POST /webhooks/nibss (railRef, SUCCESS)
        Webhook->>Ledger: Deduplicate by (railRef, eventType) — already SUCCEEDED (no-op)
    end
```

---

## 3. Explicit Failure (Immediate Rejection → Reversal)

When the rail explicitly rejects the transfer (for example, invalid destination account or receiving bank unavailable), it is safe to release the hold with an append-only reversal transaction.

```mermaid
sequenceDiagram
    autonumber
    participant Worker as payout-worker
    participant Sim as nibss-simulator
    participant Ledger as ledger (PostgreSQL)
    participant Webhook as webhook

    Worker->>Sim: initiateTransfer(clientRef, amountKobo: 500000)
    Sim-->>Worker: FAILED (explicit rejection code, e.g. INVALID_ACCOUNT)
    Worker->>Ledger: BEGIN TX: append TRANSFER_RELEASE reversal + mark FAILED
    Note over Ledger: COMMIT (hold cleared, Ada's available balance restored)

    opt If webhook also sends FAILED
        Sim->>Webhook: POST /webhooks/nibss (railRef, FAILED)
        Webhook->>Ledger: Deduplicate — already FAILED (no-op)
    end
```

---

## 4. Timeout / Unknown Outcome (Keep Hold → Query Status)

A timeout does **not** mean the transfer failed. Bola's bank may already have credited her while the response was lost on the network. Auto-refunding on timeout creates a **double-loss** (Ada gets her money back *and* Bola keeps it).

```mermaid
sequenceDiagram
    autonumber
    actor Ada as Ada
    participant Worker as payout-worker
    participant Sim as nibss-simulator
    participant Ledger as ledger (PostgreSQL)

    Worker->>Sim: initiateTransfer(clientRef, amountKobo: 500000)
    Sim--xWorker: Network timeout / 504 (NO definitive answer)

    Worker->>Ledger: Mark transfer PENDING_UNKNOWN (DO NOT release hold)
    Note over Ledger: Ada's 500000 kobo stays locked in customer:ada:pending

    loop Bounded status-query schedule (exponential backoff)
        Worker->>Sim: queryStatus(clientRef)
        alt Still unknown
            Sim-->>Worker: PENDING / UNKNOWN
            Note over Worker: Keep hold, retry later
        else Confirmed SUCCESS
            Sim-->>Worker: SUCCESS (railRef)
            Worker->>Ledger: Append TRANSFER_SETTLE + mark SUCCEEDED
        else Confirmed FAILED
            Sim-->>Worker: FAILED (explicit final code)
            Worker->>Ledger: Append TRANSFER_RELEASE + mark FAILED
        end
    end

    Note over Worker: If still unknown after max attempts, escalate to ops alert & reconciliation
```

---

## 5. Duplicates (Client Retry, Kafka Redelivery, Duplicate Webhook)

At-least-once delivery means duplicates are normal, not exceptional. Every layer protects against them:

```mermaid
sequenceDiagram
    autonumber
    actor Ada as Ada
    participant API as api
    participant Ledger as ledger (PostgreSQL)
    participant Kafka as Kafka / Redpanda
    participant Worker as payout-worker
    participant Sim as nibss-simulator
    participant Webhook as webhook

    Ada->>API: POST /transfers (Idempotency-Key: k1)
    API->>Ledger: Process & store response under key k1
    API-->>Ada: 202 Accepted (transferId: T1)

    Ada->>API: RETRY POST /transfers (Idempotency-Key: k1)
    API->>Ledger: Key k1 already exists (same request hash)
    API-->>Ada: Return original 202 (transferId: T1) — NO second debit

    Kafka->>Worker: Redeliver transfer.requested (event_id: E1)
    Worker->>Ledger: Check processed_events(E1) — already processed
    Worker-->>Kafka: Commit offset (no second rail call)

    Sim->>Webhook: Duplicate webhook (railRef: R1, eventType: SUCCESS)
    Webhook->>Ledger: Insert webhook_inbox(R1, SUCCESS) — conflict ignored
    Webhook-->>Sim: 200 OK (no second ledger entry)
```

---

## 6. Late Reversal (Success First, Reversed Later)

Occasionally a transfer is confirmed successful, and hours later the switch or receiving bank reverses it (for example, compliance hold or settlement exception).

```mermaid
sequenceDiagram
    autonumber
    participant Sim as nibss-simulator
    participant Webhook as webhook
    participant Ledger as ledger (PostgreSQL)
    participant Recon as reconciliation

    Note over Ledger: Transfer T1 is already SUCCEEDED (TRANSFER_HOLD + TRANSFER_SETTLE committed)
    Sim->>Webhook: POST /webhooks/nibss (railRef: R1, eventType: LATE_REVERSAL)
    Webhook->>Ledger: BEGIN TX: record webhook_inbox(R1, LATE_REVERSAL)
    Webhook->>Ledger: Append TRANSFER_LATE_REVERSAL (DR clearing:nip_outbound, CR customer:ada:available)
    Webhook->>Ledger: Update transfer T1 status -> REVERSED
    Note over Ledger: COMMIT (append-only history preserved)
    Webhook-->>Sim: 200 OK

    Recon->>Sim: Fetch settlement file for day D
    Recon->>Ledger: Compare settled entries vs. settlement file
    Note over Recon: Confirms T1 reversal matches settlement file (or flags mismatch if missing)
```

---

## 7. Reconciliation Loop

Each party keeps its own ledger. Periodically, `reconciliation` compares our internal ledger against the simulator's settlement file and classifies every record:

| Classification | Meaning | Action |
| :--- | :--- | :--- |
| `MATCHED` | Reference, currency, amount (kobo), and final status match on both sides. | None. |
| `MISSING_IN_SETTLEMENT` | Our ledger shows `SUCCEEDED`, but the settlement file does not contain it. | Alert ops; check status query / next settlement window. |
| `MISSING_IN_LEDGER` | Settlement file shows a transfer/reversal we do not have locally. | High-severity alert; investigate and post manual/approved adjustment. |
| `AMOUNT_MISMATCH` | Same reference, different `amount_kobo`. | High-severity alert; halt automated adjustment until investigated. |
| `STATUS_MISMATCH` | Our ledger says `PENDING_UNKNOWN` or `FAILED`, settlement says `SUCCEEDED` (or vice versa). | Resolve via authoritative status/settlement evidence and append compensating entry. |
