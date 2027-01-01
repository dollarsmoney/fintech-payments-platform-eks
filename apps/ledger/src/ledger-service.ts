import { enqueueOutboxEvent, type DbClient, type DbExecutor } from "@fintech/db";
import {
  assertPositiveKobo,
  toKobo,
  type AccountKind,
  type AccountOwnerType,
  type Currency,
  type Kobo,
  type PostTransactionInput,
  type TransferStatus
} from "@fintech/types";
import {
  AccountNotFoundError,
  InsufficientFundsError,
  InvalidStateTransitionError,
  TransferNotFoundError,
  UnbalancedTransactionError
} from "./errors.js";

export const SYSTEM_ACCOUNTS = {
  SETTLEMENT_NIBSS_POOL: "settlement:nibss_pool",
  CLEARING_NIP_OUTBOUND: "clearing:nip_outbound"
} as const;

export interface AccountRecord {
  id: string;
  code: string;
  ownerType: AccountOwnerType;
  accountKind: AccountKind;
  currency: Currency;
  allowNegative: boolean;
}

export interface TransferRecord {
  id: string;
  idempotencyKey: string;
  clientReference: string;
  sourceAvailableAccountId: string;
  sourcePendingAccountId: string;
  destinationBankCode: string;
  destinationAccountNumber: string;
  destinationAccountName: string;
  currency: Currency;
  amountKobo: Kobo;
  status: TransferStatus;
  railReference: string | null;
  failureReason: string | null;
  holdTxId: string;
  settlementTxId: string | null;
  releaseTxId: string | null;
  reversalTxId: string | null;
}

export interface PostTransactionResult {
  transactionId: string;
  replayed: boolean;
}

export interface InitiateTransferInput {
  idempotencyKey: string;
  clientReference: string;
  customerId: string;
  destinationBankCode: string;
  destinationAccountNumber: string;
  destinationAccountName: string;
  currency?: Currency;
  amountKobo: Kobo;
}

export interface InitiateTransferResult {
  transfer: TransferRecord;
  replayed: boolean;
}

function mapAccountRow(row: Record<string, unknown>): AccountRecord {
  return {
    id: String(row.id),
    code: String(row.code),
    ownerType: row.owner_type as AccountOwnerType,
    accountKind: row.account_kind as AccountKind,
    currency: row.currency as Currency,
    allowNegative: Boolean(row.allow_negative)
  };
}

function mapTransferRow(row: Record<string, unknown>): TransferRecord {
  return {
    id: String(row.id),
    idempotencyKey: String(row.idempotency_key),
    clientReference: String(row.client_reference),
    sourceAvailableAccountId: String(row.source_available_account_id),
    sourcePendingAccountId: String(row.source_pending_account_id),
    destinationBankCode: String(row.destination_bank_code),
    destinationAccountNumber: String(row.destination_account_number),
    destinationAccountName: String(row.destination_account_name),
    currency: row.currency as Currency,
    amountKobo: toKobo(String(row.amount_kobo)),
    status: row.status as TransferStatus,
    railReference: row.rail_reference ? String(row.rail_reference) : null,
    failureReason: row.failure_reason ? String(row.failure_reason) : null,
    holdTxId: String(row.hold_tx_id),
    settlementTxId: row.settlement_tx_id ? String(row.settlement_tx_id) : null,
    releaseTxId: row.release_tx_id ? String(row.release_tx_id) : null,
    reversalTxId: row.reversal_tx_id ? String(row.reversal_tx_id) : null
  };
}

export class LedgerService {
  constructor(private readonly db: DbClient) {}

  async ensureAccount(params: {
    code: string;
    ownerType: AccountOwnerType;
    accountKind: AccountKind;
    currency?: Currency;
    allowNegative?: boolean;
  }): Promise<AccountRecord> {
    const currency = params.currency ?? "NGN";
    const allowNegative = params.allowNegative ?? params.ownerType === "SYSTEM";

    const res = await this.db.query(
      `INSERT INTO accounts (code, owner_type, account_kind, currency, allow_negative)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (code) DO UPDATE SET code = EXCLUDED.code
       RETURNING *`,
      [params.code, params.ownerType, params.accountKind, currency, allowNegative]
    );
    return mapAccountRow(res.rows[0]!);
  }

  async ensureSystemAccounts(currency: Currency = "NGN"): Promise<{
    settlementPool: AccountRecord;
    clearingOutbound: AccountRecord;
  }> {
    const settlementPool = await this.ensureAccount({
      code: SYSTEM_ACCOUNTS.SETTLEMENT_NIBSS_POOL,
      ownerType: "SYSTEM",
      accountKind: "SETTLEMENT",
      currency,
      allowNegative: true
    });
    const clearingOutbound = await this.ensureAccount({
      code: SYSTEM_ACCOUNTS.CLEARING_NIP_OUTBOUND,
      ownerType: "SYSTEM",
      accountKind: "CLEARING",
      currency,
      allowNegative: true
    });
    return { settlementPool, clearingOutbound };
  }

  async ensureCustomerWallet(
    customerId: string,
    currency: Currency = "NGN"
  ): Promise<{ available: AccountRecord; pending: AccountRecord }> {
    const available = await this.ensureAccount({
      code: `customer:${customerId}:available`,
      ownerType: "CUSTOMER",
      accountKind: "AVAILABLE",
      currency,
      allowNegative: false
    });
    const pending = await this.ensureAccount({
      code: `customer:${customerId}:pending`,
      ownerType: "CUSTOMER",
      accountKind: "PENDING",
      currency,
      allowNegative: false
    });
    return { available, pending };
  }

  async getAccountByCode(code: string, executor: DbExecutor = this.db): Promise<AccountRecord> {
    const res = await executor.query(`SELECT * FROM accounts WHERE code = $1`, [code]);
    if (!res.rows[0]) {
      throw new AccountNotFoundError(code);
    }
    return mapAccountRow(res.rows[0]);
  }

  async getBalance(accountId: string, currency: Currency = "NGN", executor: DbExecutor = this.db): Promise<Kobo> {
    const res = await executor.query<{ balance_kobo: string }>(
      `SELECT COALESCE(
         SUM(CASE WHEN direction = 'CREDIT' THEN amount_kobo ELSE -amount_kobo END),
         0
       )::text AS balance_kobo
       FROM ledger_entries
       WHERE account_id = $1 AND currency = $2`,
      [accountId, currency]
    );
    return toKobo(res.rows[0]?.balance_kobo ?? "0");
  }

  async getTransfer(transferId: string): Promise<TransferRecord> {
    const res = await this.db.query(`SELECT * FROM transfers WHERE id = $1`, [transferId]);
    if (!res.rows[0]) {
      throw new TransferNotFoundError(transferId);
    }
    return mapTransferRow(res.rows[0]);
  }

  /**
   * Core double-entry posting primitive.
   * - Validates strictly positive integer kobo amounts.
   * - Validates zero-sum per currency before writing.
   * - Idempotent on idempotencyKey.
   * - Locks involved accounts in deterministic order (SELECT ... FOR UPDATE)
   *   and enforces non-negative balances on accounts with allow_negative = FALSE.
   */
  async postTransactionInTx(
    tx: DbExecutor,
    input: PostTransactionInput
  ): Promise<PostTransactionResult> {
    if (input.entries.length < 2) {
      throw new Error("A double-entry transaction must contain at least 2 entries");
    }

    // 1. Validate positive integer kobo & zero-sum per currency
    const totalsByCurrency = new Map<Currency, bigint>();
    for (const entry of input.entries) {
      const amt = assertPositiveKobo(entry.amountKobo);
      const signed = entry.direction === "CREDIT" ? amt : -amt;
      totalsByCurrency.set(entry.currency, (totalsByCurrency.get(entry.currency) ?? 0n) + signed);
    }
    for (const [currency, net] of totalsByCurrency.entries()) {
      if (net !== 0n) {
        throw new UnbalancedTransactionError(currency, net);
      }
    }

    // 2. Idempotency check
    const existing = await tx.query<{ id: string }>(
      `SELECT id FROM ledger_transactions WHERE idempotency_key = $1`,
      [input.idempotencyKey]
    );
    if (existing.rows[0]) {
      return { transactionId: existing.rows[0].id, replayed: true };
    }

    // 3. Lock accounts in deterministic UUID order to prevent deadlocks
    const accountIds = [...new Set(input.entries.map((e) => e.accountId))].sort();
    const lockedRes = await tx.query(
      `SELECT * FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [accountIds]
    );
    const lockedAccounts = new Map<string, AccountRecord>();
    for (const row of lockedRes.rows) {
      const acc = mapAccountRow(row);
      lockedAccounts.set(acc.id, acc);
    }
    for (const id of accountIds) {
      if (!lockedAccounts.has(id)) {
        throw new AccountNotFoundError(id);
      }
    }

    // 4. Enforce non-negative balance constraint for customer accounts
    const deltas = new Map<string, bigint>(); // key = accountId|currency
    for (const entry of input.entries) {
      const key = `${entry.accountId}|${entry.currency}`;
      const signed = entry.direction === "CREDIT" ? entry.amountKobo : -entry.amountKobo;
      deltas.set(key, (deltas.get(key) ?? 0n) + signed);
    }

    for (const [key, delta] of deltas.entries()) {
      if (delta >= 0n) continue;
      const [accountId, currency] = key.split("|") as [string, Currency];
      const account = lockedAccounts.get(accountId)!;
      if (!account.allowNegative) {
        const currentBalance = await this.getBalance(accountId, currency, tx);
        if (currentBalance + delta < 0n) {
          throw new InsufficientFundsError(account.code, currentBalance, -delta);
        }
      }
    }

    // 5. Insert transaction header
    const txRes = await tx.query<{ id: string }>(
      `INSERT INTO ledger_transactions (idempotency_key, tx_type, reference, description, reverses_tx_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [
        input.idempotencyKey,
        input.txType,
        input.reference,
        input.description ?? null,
        input.reversesTxId ?? null
      ]
    );
    const transactionId = txRes.rows[0]!.id;

    // 6. Insert immutable journal entries
    for (const entry of input.entries) {
      await tx.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, currency, direction, amount_kobo)
         VALUES ($1, $2, $3, $4, $5::bigint)`,
        [transactionId, entry.accountId, entry.currency, entry.direction, entry.amountKobo.toString()]
      );
    }

    return { transactionId, replayed: false };
  }

  async postTransaction(input: PostTransactionInput): Promise<PostTransactionResult> {
    return this.db.withTransaction((tx) => this.postTransactionInTx(tx, input));
  }

  /**
   * Credit a customer's available wallet from the settlement pool.
   */
  async deposit(params: {
    idempotencyKey: string;
    customerId: string;
    amountKobo: Kobo;
    reference: string;
    currency?: Currency;
  }): Promise<PostTransactionResult> {
    const currency = params.currency ?? "NGN";
    const amountKobo = assertPositiveKobo(params.amountKobo);

    return this.db.withTransaction(async (tx) => {
      const settlement = await this.getAccountByCode(SYSTEM_ACCOUNTS.SETTLEMENT_NIBSS_POOL, tx);
      const available = await this.getAccountByCode(`customer:${params.customerId}:available`, tx);

      return this.postTransactionInTx(tx, {
        idempotencyKey: params.idempotencyKey,
        txType: "DEPOSIT",
        reference: params.reference,
        description: `Deposit to ${params.customerId}`,
        entries: [
          { accountId: settlement.id, currency, direction: "DEBIT", amountKobo },
          { accountId: available.id, currency, direction: "CREDIT", amountKobo }
        ]
      });
    });
  }

  /**
   * Phase 1 of an outbound transfer (atomic transaction):
   * - Idempotent on idempotencyKey
   * - Holds funds: DEBIT available, CREDIT pending
   * - Inserts transfer record with status PENDING
   * - Writes transfer.requested event to transactional outbox
   */
  async initiateTransferHold(input: InitiateTransferInput): Promise<InitiateTransferResult> {
    const currency = input.currency ?? "NGN";
    const amountKobo = assertPositiveKobo(input.amountKobo);

    return this.db.withTransaction(async (tx) => {
      const existing = await tx.query(
        `SELECT * FROM transfers WHERE idempotency_key = $1`,
        [input.idempotencyKey]
      );
      if (existing.rows[0]) {
        return { transfer: mapTransferRow(existing.rows[0]), replayed: true };
      }

      const available = await this.getAccountByCode(`customer:${input.customerId}:available`, tx);
      const pending = await this.getAccountByCode(`customer:${input.customerId}:pending`, tx);

      const hold = await this.postTransactionInTx(tx, {
        idempotencyKey: `hold:${input.idempotencyKey}`,
        txType: "TRANSFER_HOLD",
        reference: input.clientReference,
        description: `Hold for transfer to ${input.destinationAccountName} (${input.destinationBankCode})`,
        entries: [
          { accountId: available.id, currency, direction: "DEBIT", amountKobo },
          { accountId: pending.id, currency, direction: "CREDIT", amountKobo }
        ]
      });

      const transferRes = await tx.query(
        `INSERT INTO transfers (
           idempotency_key,
           client_reference,
           source_available_account_id,
           source_pending_account_id,
           destination_bank_code,
           destination_account_number,
           destination_account_name,
           currency,
           amount_kobo,
           status,
           hold_tx_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::bigint, 'PENDING', $10)
         RETURNING *`,
        [
          input.idempotencyKey,
          input.clientReference,
          available.id,
          pending.id,
          input.destinationBankCode,
          input.destinationAccountNumber,
          input.destinationAccountName,
          currency,
          amountKobo.toString(),
          hold.transactionId
        ]
      );
      const transfer = mapTransferRow(transferRes.rows[0]!);

      await enqueueOutboxEvent(tx, {
        topic: "transfers.requested",
        partitionKey: transfer.id,
        eventType: "transfer.requested",
        payload: {
          transferId: transfer.id,
          clientReference: transfer.clientReference,
          destinationBankCode: transfer.destinationBankCode,
          destinationAccountNumber: transfer.destinationAccountNumber,
          destinationAccountName: transfer.destinationAccountName,
          currency: transfer.currency,
          amountKobo: transfer.amountKobo.toString()
        }
      });

      return { transfer, replayed: false };
    });
  }

  /**
   * Timeout rule: keep the hold intact and move transfer to PENDING_UNKNOWN.
   * Never auto-refund on timeout.
   */
  async markTransferUnknown(transferId: string, reason: string): Promise<TransferRecord> {
    return this.db.withTransaction(async (tx) => {
      const res = await tx.query(`SELECT * FROM transfers WHERE id = $1 FOR UPDATE`, [transferId]);
      if (!res.rows[0]) {
        throw new TransferNotFoundError(transferId);
      }
      const transfer = mapTransferRow(res.rows[0]);
      if (transfer.status === "PENDING_UNKNOWN") {
        return transfer;
      }
      if (transfer.status !== "PENDING") {
        throw new InvalidStateTransitionError(transferId, transfer.status, "PENDING_UNKNOWN");
      }

      const updated = await tx.query(
        `UPDATE transfers
         SET status = 'PENDING_UNKNOWN', failure_reason = $2, updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [transferId, reason]
      );
      return mapTransferRow(updated.rows[0]!);
    });
  }

  /**
   * Confirmed success: DEBIT pending, CREDIT clearing:nip_outbound.
   * Safe to call multiple times (idempotent no-op if already SUCCEEDED).
   */
  async settleTransfer(transferId: string, railReference: string): Promise<TransferRecord> {
    return this.db.withTransaction(async (tx) => {
      const res = await tx.query(`SELECT * FROM transfers WHERE id = $1 FOR UPDATE`, [transferId]);
      if (!res.rows[0]) {
        throw new TransferNotFoundError(transferId);
      }
      const transfer = mapTransferRow(res.rows[0]);
      if (transfer.status === "SUCCEEDED") {
        return transfer;
      }
      if (transfer.status !== "PENDING" && transfer.status !== "PENDING_UNKNOWN") {
        throw new InvalidStateTransitionError(transferId, transfer.status, "SUCCEEDED");
      }

      const clearing = await this.getAccountByCode(SYSTEM_ACCOUNTS.CLEARING_NIP_OUTBOUND, tx);
      const settle = await this.postTransactionInTx(tx, {
        idempotencyKey: `settle:${transfer.id}`,
        txType: "TRANSFER_SETTLE",
        reference: railReference,
        description: `Settle outbound transfer ${transfer.clientReference}`,
        entries: [
          {
            accountId: transfer.sourcePendingAccountId,
            currency: transfer.currency,
            direction: "DEBIT",
            amountKobo: transfer.amountKobo
          },
          {
            accountId: clearing.id,
            currency: transfer.currency,
            direction: "CREDIT",
            amountKobo: transfer.amountKobo
          }
        ]
      });

      const updated = await tx.query(
        `UPDATE transfers
         SET status = 'SUCCEEDED',
             rail_reference = $2,
             settlement_tx_id = $3,
             failure_reason = NULL,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [transferId, railReference, settle.transactionId]
      );
      return mapTransferRow(updated.rows[0]!);
    });
  }

  /**
   * Confirmed failure: append reversal TRANSFER_RELEASE (DEBIT pending, CREDIT available).
   * Original TRANSFER_HOLD row is never modified or deleted.
   */
  async failTransfer(transferId: string, reason: string, railReference?: string): Promise<TransferRecord> {
    return this.db.withTransaction(async (tx) => {
      const res = await tx.query(`SELECT * FROM transfers WHERE id = $1 FOR UPDATE`, [transferId]);
      if (!res.rows[0]) {
        throw new TransferNotFoundError(transferId);
      }
      const transfer = mapTransferRow(res.rows[0]);
      if (transfer.status === "FAILED") {
        return transfer;
      }
      if (transfer.status !== "PENDING" && transfer.status !== "PENDING_UNKNOWN") {
        throw new InvalidStateTransitionError(transferId, transfer.status, "FAILED");
      }

      const release = await this.postTransactionInTx(tx, {
        idempotencyKey: `release:${transfer.id}`,
        txType: "TRANSFER_RELEASE",
        reference: railReference ?? transfer.clientReference,
        description: `Release hold for failed transfer ${transfer.clientReference}: ${reason}`,
        reversesTxId: transfer.holdTxId,
        entries: [
          {
            accountId: transfer.sourcePendingAccountId,
            currency: transfer.currency,
            direction: "DEBIT",
            amountKobo: transfer.amountKobo
          },
          {
            accountId: transfer.sourceAvailableAccountId,
            currency: transfer.currency,
            direction: "CREDIT",
            amountKobo: transfer.amountKobo
          }
        ]
      });

      const updated = await tx.query(
        `UPDATE transfers
         SET status = 'FAILED',
             rail_reference = COALESCE($2, rail_reference),
             failure_reason = $3,
             release_tx_id = $4,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [transferId, railReference ?? null, reason, release.transactionId]
      );
      return mapTransferRow(updated.rows[0]!);
    });
  }

  /**
   * Late reversal after a transfer already SUCCEEDED:
   * Appends TRANSFER_LATE_REVERSAL (DEBIT clearing:nip_outbound, CREDIT available).
   */
  async reverseSettledTransfer(transferId: string, reason: string, railReference?: string): Promise<TransferRecord> {
    return this.db.withTransaction(async (tx) => {
      const res = await tx.query(`SELECT * FROM transfers WHERE id = $1 FOR UPDATE`, [transferId]);
      if (!res.rows[0]) {
        throw new TransferNotFoundError(transferId);
      }
      const transfer = mapTransferRow(res.rows[0]);
      if (transfer.status === "REVERSED") {
        return transfer;
      }
      if (transfer.status !== "SUCCEEDED") {
        throw new InvalidStateTransitionError(transferId, transfer.status, "REVERSED");
      }

      const clearing = await this.getAccountByCode(SYSTEM_ACCOUNTS.CLEARING_NIP_OUTBOUND, tx);
      const reversal = await this.postTransactionInTx(tx, {
        idempotencyKey: `late-reversal:${transfer.id}`,
        txType: "TRANSFER_LATE_REVERSAL",
        reference: railReference ?? transfer.railReference ?? transfer.clientReference,
        description: `Late reversal for transfer ${transfer.clientReference}: ${reason}`,
        reversesTxId: transfer.settlementTxId ?? undefined,
        entries: [
          {
            accountId: clearing.id,
            currency: transfer.currency,
            direction: "DEBIT",
            amountKobo: transfer.amountKobo
          },
          {
            accountId: transfer.sourceAvailableAccountId,
            currency: transfer.currency,
            direction: "CREDIT",
            amountKobo: transfer.amountKobo
          }
        ]
      });

      const updated = await tx.query(
        `UPDATE transfers
         SET status = 'REVERSED',
             failure_reason = $2,
             reversal_tx_id = $3,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [transferId, reason, reversal.transactionId]
      );
      return mapTransferRow(updated.rows[0]!);
    });
  }
}
