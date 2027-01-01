import type { DbClient } from "@fintech/db";
import type { RailAdapter, SettlementRecord } from "@fintech/rail-adapter";
import { toKobo } from "@fintech/types";

export type MismatchType =
  | "MISSING_IN_SETTLEMENT"
  | "MISSING_IN_LEDGER"
  | "AMOUNT_MISMATCH"
  | "STATUS_MISMATCH";

export interface ReconciliationMismatch {
  clientReference: string;
  railReference: string | null;
  mismatchType: MismatchType;
  ledgerStatus: string | null;
  settlementStatus: string | null;
  ledgerAmountKobo: string | null;
  settlementAmountKobo: string | null;
  details: string;
}

export interface ReconciliationReport {
  runId: string;
  settlementDate: string;
  totalLedgerCount: number;
  totalSettlementCount: number;
  matchedCount: number;
  mismatchCount: number;
  mismatches: ReconciliationMismatch[];
}

interface LedgerTransferRow {
  client_reference: string;
  rail_reference: string | null;
  status: string;
  currency: string;
  amount_kobo: string;
}

export class ReconciliationService {
  constructor(
    private readonly db: DbClient,
    private readonly rail: RailAdapter
  ) {}

  /**
   * Compares our internal ledger transfers against the rail settlement file.
   * Persists the run summary and every mismatch for auditability & alerting.
   */
  async run(settlementDate?: string): Promise<ReconciliationReport> {
    const date = settlementDate ?? new Date().toISOString().slice(0, 10);
    const settlementRecords = await this.rail.fetchSettlementFile(date);

    return this.reconcileAgainstRecords(date, settlementRecords);
  }

  async reconcileAgainstRecords(
    settlementDate: string,
    settlementRecords: SettlementRecord[]
  ): Promise<ReconciliationReport> {
    const ledgerRes = await this.db.query(
      `SELECT client_reference, rail_reference, status, currency, amount_kobo::text AS amount_kobo
       FROM transfers`
    );
    const ledgerRows = ledgerRes.rows as unknown as LedgerTransferRow[];

    const ledgerByRef = new Map<string, LedgerTransferRow>();
    for (const row of ledgerRows) {
      ledgerByRef.set(row.client_reference, row);
    }

    const settlementByRef = new Map<string, SettlementRecord>();
    for (const rec of settlementRecords) {
      settlementByRef.set(rec.clientReference, rec);
    }

    const mismatches: ReconciliationMismatch[] = [];
    let matchedCount = 0;

    // 1. Check every internal transfer against the settlement file
    for (const row of ledgerRows) {
      const settled = settlementByRef.get(row.client_reference);
      if (!settled) {
        // Only flag finalized/in-flight transfers that are expected in settlement
        if (row.status === "SUCCEEDED" || row.status === "REVERSED" || row.status === "PENDING_UNKNOWN") {
          mismatches.push({
            clientReference: row.client_reference,
            railReference: row.rail_reference,
            mismatchType: "MISSING_IN_SETTLEMENT",
            ledgerStatus: row.status,
            settlementStatus: null,
            ledgerAmountKobo: row.amount_kobo,
            settlementAmountKobo: null,
            details: `Ledger has status ${row.status} but record is missing from settlement file`
          });
        }
        continue;
      }

      const ledgerAmt = toKobo(row.amount_kobo);
      const settledAmt = toKobo(settled.amountKobo);

      if (ledgerAmt !== settledAmt) {
        mismatches.push({
          clientReference: row.client_reference,
          railReference: settled.railReference,
          mismatchType: "AMOUNT_MISMATCH",
          ledgerStatus: row.status,
          settlementStatus: settled.status,
          ledgerAmountKobo: ledgerAmt.toString(),
          settlementAmountKobo: settledAmt.toString(),
          details: `Amount mismatch: ledger=${ledgerAmt.toString()} kobo, settlement=${settledAmt.toString()} kobo`
        });
      } else if (row.status !== settled.status) {
        mismatches.push({
          clientReference: row.client_reference,
          railReference: settled.railReference,
          mismatchType: "STATUS_MISMATCH",
          ledgerStatus: row.status,
          settlementStatus: settled.status,
          ledgerAmountKobo: ledgerAmt.toString(),
          settlementAmountKobo: settledAmt.toString(),
          details: `Status mismatch: ledger=${row.status}, settlement=${settled.status}`
        });
      } else {
        matchedCount += 1;
      }
    }

    // 2. Check for settlement records we do not have in our ledger at all
    for (const rec of settlementRecords) {
      if (!ledgerByRef.has(rec.clientReference)) {
        mismatches.push({
          clientReference: rec.clientReference,
          railReference: rec.railReference,
          mismatchType: "MISSING_IN_LEDGER",
          ledgerStatus: null,
          settlementStatus: rec.status,
          ledgerAmountKobo: null,
          settlementAmountKobo: rec.amountKobo,
          details: `Settlement file contains ${rec.status} transfer missing from internal ledger`
        });
      }
    }

    // 3. Persist reconciliation run and mismatches atomically
    const runId = await this.db.withTransaction(async (tx) => {
      const runRes = await tx.query<{ id: string }>(
        `INSERT INTO reconciliation_runs (
           settlement_date,
           total_ledger_count,
           total_settlement_count,
           matched_count,
           mismatch_count
         ) VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [
          settlementDate,
          ledgerRows.length,
          settlementRecords.length,
          matchedCount,
          mismatches.length
        ]
      );
      const id = runRes.rows[0]!.id;

      for (const m of mismatches) {
        await tx.query(
          `INSERT INTO reconciliation_mismatches (
             run_id,
             client_reference,
             rail_reference,
             mismatch_type,
             ledger_status,
             settlement_status,
             ledger_amount_kobo,
             settlement_amount_kobo,
             details
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::bigint, $8::bigint, $9)`,
          [
            id,
            m.clientReference,
            m.railReference,
            m.mismatchType,
            m.ledgerStatus,
            m.settlementStatus,
            m.ledgerAmountKobo,
            m.settlementAmountKobo,
            m.details
          ]
        );
      }

      return id;
    });

    return {
      runId,
      settlementDate,
      totalLedgerCount: ledgerRows.length,
      totalSettlementCount: settlementRecords.length,
      matchedCount,
      mismatchCount: mismatches.length,
      mismatches
    };
  }
}
