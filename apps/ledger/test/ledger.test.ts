import { PGlite } from "@electric-sql/pglite";
import { loadMigrationSql, type DbClient, type DbExecutor, type QueryResult, type QueryResultRow } from "@fintech/db";
import { toKobo } from "@fintech/types";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import {
  InsufficientFundsError,
  InvalidStateTransitionError,
  LedgerService,
  SYSTEM_ACCOUNTS,
  UnbalancedTransactionError
} from "../src/index.js";

/**
 * Wraps @electric-sql/pglite (real PostgreSQL compiled to WASM) in our DbClient interface.
 * Because PGlite is single-connection, withTransaction serializes concurrent transactions
 * just like row-level locks on a multi-connection Postgres server.
 */
async function createTestDb(): Promise<DbClient> {
  const pg = new PGlite();
  const sql = await loadMigrationSql("0001_ledger.sql");
  await pg.exec(sql);

  let mutex: Promise<void> = Promise.resolve();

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
      let release!: () => void;
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      const prev = mutex;
      mutex = prev.then(() => next);
      await prev;

      try {
        await pg.exec("BEGIN");
        const result = await fn({ query: wrapQuery });
        await pg.exec("COMMIT");
        return result;
      } catch (err) {
        await pg.exec("ROLLBACK");
        throw err;
      } finally {
        release();
      }
    },
    async close(): Promise<void> {
      await pg.close();
    }
  };
}

async function assertGlobalZeroSum(db: DbClient): Promise<void> {
  const res = await db.query<{ currency: string; net_kobo: string }>(
    `SELECT currency,
            SUM(CASE WHEN direction = 'CREDIT' THEN amount_kobo ELSE -amount_kobo END)::text AS net_kobo
     FROM ledger_entries
     GROUP BY currency`
  );
  for (const row of res.rows) {
    expect(row.net_kobo).toBe("0");
  }
}

describe("Append-only double-entry ledger", () => {
  let db: DbClient;
  let ledger: LedgerService;

  beforeEach(async () => {
    db = await createTestDb();
    ledger = new LedgerService(db);
    await ledger.ensureSystemAccounts("NGN");
    await ledger.ensureCustomerWallet("ada", "NGN");
  });

  afterEach(async () => {
    await db.close();
  });

  it("rejects floating-point, zero, and negative kobo amounts", async () => {
    expect(() => toKobo(100.5)).toThrow(/safe integer/i);
    expect(() => toKobo("100.50")).toThrow(/integer/i);

    await expect(
      ledger.deposit({
        idempotencyKey: "dep-zero",
        customerId: "ada",
        amountKobo: toKobo(0),
        reference: "REF-0"
      })
    ).rejects.toThrow(/strictly positive/i);

    await expect(
      ledger.deposit({
        idempotencyKey: "dep-neg",
        customerId: "ada",
        amountKobo: toKobo(-500),
        reference: "REF-NEG"
      })
    ).rejects.toThrow(/strictly positive/i);
  });

  it("enforces zero-sum balance in both service layer and PostgreSQL trigger", async () => {
    const settlement = await ledger.getAccountByCode(SYSTEM_ACCOUNTS.SETTLEMENT_NIBSS_POOL);
    const adaAvail = await ledger.getAccountByCode("customer:ada:available");

    // 1. Service layer rejects unbalanced entries
    await expect(
      ledger.postTransaction({
        idempotencyKey: "unbalanced-app",
        txType: "ADJUSTMENT",
        reference: "UNBAL-1",
        entries: [
          { accountId: settlement.id, currency: "NGN", direction: "DEBIT", amountKobo: toKobo(1000) },
          { accountId: adaAvail.id, currency: "NGN", direction: "CREDIT", amountKobo: toKobo(999) }
        ]
      })
    ).rejects.toBeInstanceOf(UnbalancedTransactionError);

    // 2. Direct SQL bypassing LedgerService is still blocked by PostgreSQL deferrable trigger
    await expect(
      db.withTransaction(async (tx) => {
        const txRes = await tx.query<{ id: string }>(
          `INSERT INTO ledger_transactions (idempotency_key, tx_type, reference)
           VALUES ('raw-unbalanced', 'ADJUSTMENT', 'RAW-1')
           RETURNING id`
        );
        const txId = txRes.rows[0]!.id;
        await tx.query(
          `INSERT INTO ledger_entries (transaction_id, account_id, currency, direction, amount_kobo)
           VALUES ($1, $2, 'NGN', 'CREDIT', 5000)`,
          [txId, adaAvail.id]
        );
      })
    ).rejects.toThrow(/unbalanced ledger transaction/i);

    await assertGlobalZeroSum(db);
  });

  it("prevents UPDATE and DELETE on ledger_entries and ledger_transactions (append-only)", async () => {
    await ledger.deposit({
      idempotencyKey: "dep-1",
      customerId: "ada",
      amountKobo: toKobo(500_000),
      reference: "DEP-1"
    });

    await expect(
      db.query(`UPDATE ledger_entries SET amount_kobo = 999999`)
    ).rejects.toThrow(/append-only ledger violation/i);

    await expect(db.query(`DELETE FROM ledger_entries`)).rejects.toThrow(
      /append-only ledger violation/i
    );

    await expect(
      db.query(`UPDATE ledger_transactions SET reference = 'TAMPERED'`)
    ).rejects.toThrow(/append-only ledger violation/i);

    await expect(db.query(`DELETE FROM ledger_transactions`)).rejects.toThrow(
      /append-only ledger violation/i
    );

    await assertGlobalZeroSum(db);
  });

  it("rejects insufficient funds and rolls back transfer and outbox rows atomically", async () => {
    await ledger.deposit({
      idempotencyKey: "dep-small",
      customerId: "ada",
      amountKobo: toKobo(100_000), // ₦1,000.00
      reference: "DEP-SMALL"
    });

    await expect(
      ledger.initiateTransferHold({
        idempotencyKey: "tx-too-big",
        clientReference: "CLI-TOO-BIG",
        customerId: "ada",
        destinationBankCode: "044",
        destinationAccountNumber: "0123456789",
        destinationAccountName: "Bola Ade",
        amountKobo: toKobo(200_000) // ₦2,000.00
      })
    ).rejects.toBeInstanceOf(InsufficientFundsError);

    const adaAvail = await ledger.getAccountByCode("customer:ada:available");
    const adaPending = await ledger.getAccountByCode("customer:ada:pending");
    expect(await ledger.getBalance(adaAvail.id)).toBe(100_000n);
    expect(await ledger.getBalance(adaPending.id)).toBe(0n);

    const transfers = await db.query(`SELECT COUNT(*)::int AS cnt FROM transfers`);
    const outbox = await db.query(`SELECT COUNT(*)::int AS cnt FROM outbox_events`);
    expect(transfers.rows[0]?.cnt).toBe(0);
    expect(outbox.rows[0]?.cnt).toBe(0);

    await assertGlobalZeroSum(db);
  });

  it("handles duplicate idempotency keys without double-crediting or double-debiting", async () => {
    const firstDep = await ledger.deposit({
      idempotencyKey: "dep-dup",
      customerId: "ada",
      amountKobo: toKobo(500_000),
      reference: "DEP-DUP"
    });
    const secondDep = await ledger.deposit({
      idempotencyKey: "dep-dup",
      customerId: "ada",
      amountKobo: toKobo(500_000),
      reference: "DEP-DUP"
    });
    expect(firstDep.replayed).toBe(false);
    expect(secondDep.replayed).toBe(true);
    expect(secondDep.transactionId).toBe(firstDep.transactionId);

    const firstTx = await ledger.initiateTransferHold({
      idempotencyKey: "xfer-dup",
      clientReference: "CLI-DUP",
      customerId: "ada",
      destinationBankCode: "044",
      destinationAccountNumber: "0123456789",
      destinationAccountName: "Bola Ade",
      amountKobo: toKobo(300_000)
    });
    const secondTx = await ledger.initiateTransferHold({
      idempotencyKey: "xfer-dup",
      clientReference: "CLI-DUP",
      customerId: "ada",
      destinationBankCode: "044",
      destinationAccountNumber: "0123456789",
      destinationAccountName: "Bola Ade",
      amountKobo: toKobo(300_000)
    });

    expect(firstTx.replayed).toBe(false);
    expect(secondTx.replayed).toBe(true);
    expect(secondTx.transfer.id).toBe(firstTx.transfer.id);

    // Duplicate settle is also a safe idempotent no-op
    await ledger.settleTransfer(firstTx.transfer.id, "RAIL-1");
    await ledger.settleTransfer(firstTx.transfer.id, "RAIL-1");

    const adaAvail = await ledger.getAccountByCode("customer:ada:available");
    const adaPending = await ledger.getAccountByCode("customer:ada:pending");
    const clearing = await ledger.getAccountByCode(SYSTEM_ACCOUNTS.CLEARING_NIP_OUTBOUND);

    expect(await ledger.getBalance(adaAvail.id)).toBe(200_000n);
    expect(await ledger.getBalance(adaPending.id)).toBe(0n);
    expect(await ledger.getBalance(clearing.id)).toBe(300_000n);

    const outbox = await db.query(`SELECT COUNT(*)::int AS cnt FROM outbox_events`);
    expect(outbox.rows[0]?.cnt).toBe(1);

    await assertGlobalZeroSum(db);
  });

  it("prevents double-spend under 10 concurrent transfer requests", async () => {
    await ledger.deposit({
      idempotencyKey: "dep-conc",
      customerId: "ada",
      amountKobo: toKobo(500_000), // ₦5,000.00
      reference: "DEP-CONC"
    });

    // Fire 10 simultaneous ₦2,000 transfers: only 2 can succeed!
    const attempts = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        ledger.initiateTransferHold({
          idempotencyKey: `conc-${i}`,
          clientReference: `CLI-CONC-${i}`,
          customerId: "ada",
          destinationBankCode: "044",
          destinationAccountNumber: "0123456789",
          destinationAccountName: "Bola Ade",
          amountKobo: toKobo(200_000)
        })
      )
    );

    const succeeded = attempts.filter((r) => r.status === "fulfilled");
    const failed = attempts.filter((r) => r.status === "rejected");

    expect(succeeded).toHaveLength(2);
    expect(failed).toHaveLength(8);
    for (const f of failed) {
      expect(f.status === "rejected" && f.reason).toBeInstanceOf(InsufficientFundsError);
    }

    const adaAvail = await ledger.getAccountByCode("customer:ada:available");
    const adaPending = await ledger.getAccountByCode("customer:ada:pending");
    expect(await ledger.getBalance(adaAvail.id)).toBe(100_000n);
    expect(await ledger.getBalance(adaPending.id)).toBe(400_000n);

    const outbox = await db.query(`SELECT COUNT(*)::int AS cnt FROM outbox_events`);
    expect(outbox.rows[0]?.cnt).toBe(2);

    await assertGlobalZeroSum(db);
  });

  it("keeps the hold on timeout (PENDING_UNKNOWN) and never auto-refunds", async () => {
    await ledger.deposit({
      idempotencyKey: "dep-timeout",
      customerId: "ada",
      amountKobo: toKobo(500_000),
      reference: "DEP-TO"
    });

    const { transfer } = await ledger.initiateTransferHold({
      idempotencyKey: "xfer-timeout",
      clientReference: "CLI-TO",
      customerId: "ada",
      destinationBankCode: "044",
      destinationAccountNumber: "0123456789",
      destinationAccountName: "Bola Ade",
      amountKobo: toKobo(400_000)
    });

    const unknown = await ledger.markTransferUnknown(transfer.id, "504 Gateway Timeout");
    expect(unknown.status).toBe("PENDING_UNKNOWN");

    const adaAvail = await ledger.getAccountByCode("customer:ada:available");
    const adaPending = await ledger.getAccountByCode("customer:ada:pending");

    // Hold stays intact — Ada only has ₦1,000 available, NOT ₦5,000
    expect(await ledger.getBalance(adaAvail.id)).toBe(100_000n);
    expect(await ledger.getBalance(adaPending.id)).toBe(400_000n);

    // Trying to spend the held money must fail
    await expect(
      ledger.initiateTransferHold({
        idempotencyKey: "xfer-double-spend",
        clientReference: "CLI-DS",
        customerId: "ada",
        destinationBankCode: "044",
        destinationAccountNumber: "0123456789",
        destinationAccountName: "Bola Ade",
        amountKobo: toKobo(200_000)
      })
    ).rejects.toBeInstanceOf(InsufficientFundsError);

    // Later status query confirms success -> settles from PENDING_UNKNOWN
    const settled = await ledger.settleTransfer(transfer.id, "RAIL-TO-1");
    expect(settled.status).toBe("SUCCEEDED");
    expect(await ledger.getBalance(adaPending.id)).toBe(0n);

    // Cannot fail an already succeeded transfer
    await expect(ledger.failTransfer(transfer.id, "Too late")).rejects.toBeInstanceOf(
      InvalidStateTransitionError
    );

    await assertGlobalZeroSum(db);
  });

  it("releases hold via append-only reversal on explicit failure", async () => {
    await ledger.deposit({
      idempotencyKey: "dep-fail",
      customerId: "ada",
      amountKobo: toKobo(500_000),
      reference: "DEP-FAIL"
    });

    const { transfer } = await ledger.initiateTransferHold({
      idempotencyKey: "xfer-fail",
      clientReference: "CLI-FAIL",
      customerId: "ada",
      destinationBankCode: "044",
      destinationAccountNumber: "0000000000",
      destinationAccountName: "Invalid Account",
      amountKobo: toKobo(300_000)
    });

    const failed = await ledger.failTransfer(transfer.id, "INVALID_ACCOUNT", "RAIL-FAIL-1");
    expect(failed.status).toBe("FAILED");
    expect(failed.releaseTxId).toBeTruthy();

    const adaAvail = await ledger.getAccountByCode("customer:ada:available");
    const adaPending = await ledger.getAccountByCode("customer:ada:pending");
    expect(await ledger.getBalance(adaAvail.id)).toBe(500_000n);
    expect(await ledger.getBalance(adaPending.id)).toBe(0n);

    // Original hold tx + reversal tx both remain in the immutable ledger
    const txRows = await db.query<{ tx_type: string }>(
      `SELECT tx_type FROM ledger_transactions ORDER BY created_at ASC`
    );
    expect(txRows.rows.map((r) => r.tx_type)).toEqual([
      "DEPOSIT",
      "TRANSFER_HOLD",
      "TRANSFER_RELEASE"
    ]);

    await assertGlobalZeroSum(db);
  });

  it("supports late reversal after prior success using compensating entry", async () => {
    await ledger.deposit({
      idempotencyKey: "dep-late",
      customerId: "ada",
      amountKobo: toKobo(500_000),
      reference: "DEP-LATE"
    });

    const { transfer } = await ledger.initiateTransferHold({
      idempotencyKey: "xfer-late",
      clientReference: "CLI-LATE",
      customerId: "ada",
      destinationBankCode: "044",
      destinationAccountNumber: "0123456789",
      destinationAccountName: "Bola Ade",
      amountKobo: toKobo(300_000)
    });

    await ledger.settleTransfer(transfer.id, "RAIL-LATE-1");
    const reversed = await ledger.reverseSettledTransfer(
      transfer.id,
      "Receiving bank settlement reversal"
    );
    expect(reversed.status).toBe("REVERSED");
    expect(reversed.reversalTxId).toBeTruthy();

    const adaAvail = await ledger.getAccountByCode("customer:ada:available");
    const clearing = await ledger.getAccountByCode(SYSTEM_ACCOUNTS.CLEARING_NIP_OUTBOUND);
    expect(await ledger.getBalance(adaAvail.id)).toBe(500_000n);
    expect(await ledger.getBalance(clearing.id)).toBe(0n);

    await assertGlobalZeroSum(db);
  });
});
