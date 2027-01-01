import { PGlite } from "@electric-sql/pglite";
import { loadMigrationSql, type DbClient, type DbExecutor, type QueryResult, type QueryResultRow } from "@fintech/db";
import { LedgerService } from "@fintech/ledger";
import type { RailAdapter, SettlementRecord } from "@fintech/rail-adapter";
import { toKobo } from "@fintech/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReconciliationService } from "../src/index.js";

async function createTestDb(): Promise<DbClient> {
  const pg = new PGlite();
  await pg.exec(await loadMigrationSql("0001_ledger.sql"));
  await pg.exec(await loadMigrationSql("0002_reconciliation.sql"));

  const wrapQuery = async <T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: readonly unknown[]
  ): Promise<QueryResult<T>> => {
    const res = await pg.query<T>(text, params as unknown[] | undefined);
    return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
  };

  return {
    query: wrapQuery,
    async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      try {
        await pg.exec("BEGIN");
        const result = await fn({ query: wrapQuery });
        await pg.exec("COMMIT");
        return result;
      } catch (err) {
        await pg.exec("ROLLBACK");
        throw err;
      }
    },
    async close(): Promise<void> {
      await pg.close();
    }
  };
}

describe("ReconciliationService", () => {
  let db: DbClient;
  let ledger: LedgerService;

  beforeEach(async () => {
    db = await createTestDb();
    ledger = new LedgerService(db);
    await ledger.ensureSystemAccounts("NGN");
    await ledger.ensureCustomerWallet("ada", "NGN");
    await ledger.deposit({
      idempotencyKey: "dep-recon",
      customerId: "ada",
      amountKobo: toKobo(2_000_000),
      reference: "DEP-RECON"
    });
  });

  afterEach(async () => {
    await db.close();
  });

  it("classifies matched, missing, amount-mismatch, and status-mismatch records and persists report", async () => {
    // 1. MATCHED transfer
    const t1 = await ledger.initiateTransferHold({
      idempotencyKey: "k-match",
      clientReference: "REF-MATCH",
      customerId: "ada",
      destinationBankCode: "044",
      destinationAccountNumber: "0123456789",
      destinationAccountName: "Bola Ade",
      amountKobo: toKobo(100_000)
    });
    await ledger.settleTransfer(t1.transfer.id, "RAIL-MATCH");

    // 2. MISSING_IN_SETTLEMENT transfer
    const t2 = await ledger.initiateTransferHold({
      idempotencyKey: "k-miss-settle",
      clientReference: "REF-MISS-SETTLE",
      customerId: "ada",
      destinationBankCode: "044",
      destinationAccountNumber: "0123456789",
      destinationAccountName: "Bola Ade",
      amountKobo: toKobo(150_000)
    });
    await ledger.settleTransfer(t2.transfer.id, "RAIL-MISS-SETTLE");

    // 3. AMOUNT_MISMATCH transfer
    const t3 = await ledger.initiateTransferHold({
      idempotencyKey: "k-amt",
      clientReference: "REF-AMT",
      customerId: "ada",
      destinationBankCode: "044",
      destinationAccountNumber: "0123456789",
      destinationAccountName: "Bola Ade",
      amountKobo: toKobo(200_000)
    });
    await ledger.settleTransfer(t3.transfer.id, "RAIL-AMT");

    // 4. STATUS_MISMATCH transfer (we think PENDING_UNKNOWN, settlement says SUCCEEDED)
    const t4 = await ledger.initiateTransferHold({
      idempotencyKey: "k-status",
      clientReference: "REF-STATUS",
      customerId: "ada",
      destinationBankCode: "044",
      destinationAccountNumber: "0123456789",
      destinationAccountName: "Bola Ade",
      amountKobo: toKobo(250_000)
    });
    await ledger.markTransferUnknown(t4.transfer.id, "504 timeout");

    const settlementRecords: SettlementRecord[] = [
      {
        railReference: "RAIL-MATCH",
        clientReference: "REF-MATCH",
        destinationBankCode: "044",
        destinationAccountNumber: "0123456789",
        currency: "NGN",
        amountKobo: "100000",
        status: "SUCCEEDED",
        settledAt: new Date().toISOString()
      },
      {
        railReference: "RAIL-AMT",
        clientReference: "REF-AMT",
        destinationBankCode: "044",
        destinationAccountNumber: "0123456789",
        currency: "NGN",
        amountKobo: "200050", // 50 kobo drift!
        status: "SUCCEEDED",
        settledAt: new Date().toISOString()
      },
      {
        railReference: "RAIL-STATUS",
        clientReference: "REF-STATUS",
        destinationBankCode: "044",
        destinationAccountNumber: "0123456789",
        currency: "NGN",
        amountKobo: "250000",
        status: "SUCCEEDED",
        settledAt: new Date().toISOString()
      },
      // 5. MISSING_IN_LEDGER
      {
        railReference: "RAIL-ORPHAN",
        clientReference: "REF-ORPHAN",
        destinationBankCode: "044",
        destinationAccountNumber: "0123456789",
        currency: "NGN",
        amountKobo: "300000",
        status: "SUCCEEDED",
        settledAt: new Date().toISOString()
      }
    ];

    const stubRail: RailAdapter = {
      nameEnquiry: async () => ({ found: false, bankCode: "044", accountNumber: "" }),
      initiateTransfer: async () => ({ status: "UNKNOWN", reason: "unused" }),
      queryStatus: async () => ({ status: "UNKNOWN", reason: "unused" }),
      fetchSettlementFile: async () => settlementRecords
    };

    const recon = new ReconciliationService(db, stubRail);
    const report = await recon.run("2026-12-22");

    expect(report.totalLedgerCount).toBe(4);
    expect(report.totalSettlementCount).toBe(4);
    expect(report.matchedCount).toBe(1);
    expect(report.mismatchCount).toBe(4);

    const byType = new Map(report.mismatches.map((m) => [m.mismatchType, m]));
    expect(byType.get("MISSING_IN_SETTLEMENT")?.clientReference).toBe("REF-MISS-SETTLE");
    expect(byType.get("MISSING_IN_LEDGER")?.clientReference).toBe("REF-ORPHAN");
    expect(byType.get("AMOUNT_MISMATCH")?.clientReference).toBe("REF-AMT");
    expect(byType.get("STATUS_MISMATCH")?.clientReference).toBe("REF-STATUS");

    // Verify persisted in PostgreSQL
    const runs = await db.query<{ mismatch_count: number }>(
      `SELECT mismatch_count FROM reconciliation_runs WHERE id = $1`,
      [report.runId]
    );
    expect(runs.rows[0]?.mismatch_count).toBe(4);

    const stored = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM reconciliation_mismatches WHERE run_id = $1`,
      [report.runId]
    );
    expect(stored.rows[0]?.cnt).toBe(4);
  });
});
