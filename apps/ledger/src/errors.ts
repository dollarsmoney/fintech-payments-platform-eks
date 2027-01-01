export class LedgerError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class InsufficientFundsError extends LedgerError {
  constructor(accountCode: string, availableKobo: bigint, requestedKobo: bigint) {
    super(
      `Insufficient funds in ${accountCode}: available=${availableKobo.toString()} kobo, requested=${requestedKobo.toString()} kobo`,
      "INSUFFICIENT_FUNDS"
    );
  }
}

export class UnbalancedTransactionError extends LedgerError {
  constructor(currency: string, netKobo: bigint) {
    super(
      `Unbalanced transaction for ${currency}: net=${netKobo.toString()} kobo (must be 0)`,
      "UNBALANCED_TRANSACTION"
    );
  }
}

export class AccountNotFoundError extends LedgerError {
  constructor(identifier: string) {
    super(`Account not found: ${identifier}`, "ACCOUNT_NOT_FOUND");
  }
}

export class TransferNotFoundError extends LedgerError {
  constructor(transferId: string) {
    super(`Transfer not found: ${transferId}`, "TRANSFER_NOT_FOUND");
  }
}

export class InvalidStateTransitionError extends LedgerError {
  constructor(transferId: string, fromStatus: string, toStatus: string) {
    super(
      `Invalid transfer state transition for ${transferId}: ${fromStatus} -> ${toStatus}`,
      "INVALID_STATE_TRANSITION"
    );
  }
}
