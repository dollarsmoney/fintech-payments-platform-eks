-- 0001_ledger.sql
-- Pure PostgreSQL schema for an append-only, double-entry ledger
-- with integer kobo amounts, idempotency keys, transfer state machine,
-- and a transactional outbox table.
-- Uses built-in gen_random_uuid() (PostgreSQL 13+).

-- 1. Chart of accounts
CREATE TABLE IF NOT EXISTS accounts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code            TEXT NOT NULL UNIQUE,
    owner_type      TEXT NOT NULL CHECK (owner_type IN ('CUSTOMER', 'SYSTEM')),
    account_kind    TEXT NOT NULL CHECK (account_kind IN ('AVAILABLE', 'PENDING', 'CLEARING', 'SETTLEMENT')),
    currency        TEXT NOT NULL CHECK (char_length(currency) = 3),
    allow_negative  BOOLEAN NOT NULL DEFAULT FALSE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Immutable ledger transaction headers
CREATE TABLE IF NOT EXISTS ledger_transactions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key TEXT NOT NULL UNIQUE,
    tx_type         TEXT NOT NULL CHECK (
        tx_type IN (
            'DEPOSIT',
            'TRANSFER_HOLD',
            'TRANSFER_SETTLE',
            'TRANSFER_RELEASE',
            'TRANSFER_LATE_REVERSAL',
            'ADJUSTMENT'
        )
    ),
    reference       TEXT NOT NULL,
    description     TEXT,
    reverses_tx_id  UUID REFERENCES ledger_transactions(id),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Immutable double-entry journal lines (integer kobo ONLY)
CREATE TABLE IF NOT EXISTS ledger_entries (
    id              BIGSERIAL PRIMARY KEY,
    transaction_id  UUID NOT NULL REFERENCES ledger_transactions(id),
    account_id      UUID NOT NULL REFERENCES accounts(id),
    currency        TEXT NOT NULL CHECK (char_length(currency) = 3),
    direction       TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
    amount_kobo     BIGINT NOT NULL CHECK (amount_kobo > 0),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_account_currency
    ON ledger_entries (account_id, currency);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_tx_id
    ON ledger_entries (transaction_id);

-- 4. Append-only enforcement: ledger rows may NEVER be updated or deleted.
CREATE OR REPLACE FUNCTION prevent_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Append-only ledger violation: % on % is forbidden', TG_OP, TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_ledger_transactions_append_only ON ledger_transactions;
CREATE TRIGGER trg_ledger_transactions_append_only
BEFORE UPDATE OR DELETE ON ledger_transactions
FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();

DROP TRIGGER IF EXISTS trg_ledger_entries_append_only ON ledger_entries;
CREATE TRIGGER trg_ledger_entries_append_only
BEFORE UPDATE OR DELETE ON ledger_entries
FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();

-- 5. Zero-sum enforcement at COMMIT time for every (transaction_id, currency)
CREATE OR REPLACE FUNCTION check_transaction_balanced()
RETURNS TRIGGER AS $$
DECLARE
    unbalanced_count INTEGER;
BEGIN
    SELECT COUNT(*) INTO unbalanced_count
    FROM (
        SELECT
            currency,
            SUM(CASE WHEN direction = 'CREDIT' THEN amount_kobo ELSE -amount_kobo END) AS net_kobo
        FROM ledger_entries
        WHERE transaction_id = NEW.transaction_id
        GROUP BY currency
        HAVING SUM(CASE WHEN direction = 'CREDIT' THEN amount_kobo ELSE -amount_kobo END) <> 0
    ) unbalanced;

    IF unbalanced_count > 0 THEN
        RAISE EXCEPTION 'Unbalanced ledger transaction %: debits and credits must sum to zero per currency', NEW.transaction_id;
    END IF;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_ledger_entries_balanced ON ledger_entries;
CREATE CONSTRAINT TRIGGER trg_ledger_entries_balanced
AFTER INSERT ON ledger_entries
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION check_transaction_balanced();

-- 6. Outbound transfer state machine
CREATE TABLE IF NOT EXISTS transfers (
    id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key             TEXT NOT NULL UNIQUE,
    client_reference            TEXT NOT NULL UNIQUE,
    source_available_account_id UUID NOT NULL REFERENCES accounts(id),
    source_pending_account_id   UUID NOT NULL REFERENCES accounts(id),
    destination_bank_code       TEXT NOT NULL,
    destination_account_number  TEXT NOT NULL,
    destination_account_name    TEXT NOT NULL,
    currency                    TEXT NOT NULL CHECK (char_length(currency) = 3),
    amount_kobo                 BIGINT NOT NULL CHECK (amount_kobo > 0),
    status                      TEXT NOT NULL CHECK (
        status IN ('PENDING', 'PENDING_UNKNOWN', 'SUCCEEDED', 'FAILED', 'REVERSED')
    ),
    rail_reference              TEXT,
    failure_reason              TEXT,
    hold_tx_id                  UUID NOT NULL REFERENCES ledger_transactions(id),
    settlement_tx_id            UUID REFERENCES ledger_transactions(id),
    release_tx_id               UUID REFERENCES ledger_transactions(id),
    reversal_tx_id              UUID REFERENCES ledger_transactions(id),
    created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_transfers_status ON transfers (status);
CREATE INDEX IF NOT EXISTS idx_transfers_rail_ref ON transfers (rail_reference);

-- 7. Transactional outbox (PostgreSQL -> Kafka)
CREATE TABLE IF NOT EXISTS outbox_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    topic           TEXT NOT NULL,
    partition_key   TEXT NOT NULL,
    event_type      TEXT NOT NULL,
    payload         JSONB NOT NULL,
    status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PUBLISHED')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events (status, created_at)
    WHERE status = 'PENDING';

-- 8. Consumer / webhook deduplication tables
CREATE TABLE IF NOT EXISTS processed_events (
    event_id        TEXT PRIMARY KEY,
    consumer_name   TEXT NOT NULL,
    processed_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webhook_inbox (
    provider        TEXT NOT NULL,
    event_id        TEXT NOT NULL,
    event_type      TEXT NOT NULL,
    rail_reference  TEXT,
    payload         JSONB NOT NULL,
    received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, event_id)
);
