-- 0002_reconciliation.sql
-- Stores reconciliation run summaries and classified mismatches between
-- our internal ledger/transfers table and the rail settlement file.

CREATE TABLE IF NOT EXISTS reconciliation_runs (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    settlement_date         TEXT NOT NULL,
    total_ledger_count      INTEGER NOT NULL,
    total_settlement_count  INTEGER NOT NULL,
    matched_count           INTEGER NOT NULL,
    mismatch_count          INTEGER NOT NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reconciliation_mismatches (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id                  UUID NOT NULL REFERENCES reconciliation_runs(id),
    client_reference        TEXT NOT NULL,
    rail_reference          TEXT,
    mismatch_type           TEXT NOT NULL CHECK (
        mismatch_type IN (
            'MISSING_IN_SETTLEMENT',
            'MISSING_IN_LEDGER',
            'AMOUNT_MISMATCH',
            'STATUS_MISMATCH'
        )
    ),
    ledger_status           TEXT,
    settlement_status       TEXT,
    ledger_amount_kobo      BIGINT,
    settlement_amount_kobo  BIGINT,
    details                 TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_recon_mismatches_run_id
    ON reconciliation_mismatches (run_id);
