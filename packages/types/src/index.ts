/**
 * Integer kobo only. Never use floating-point numbers for money.
 * ₦1.00 = 100 kobo.
 */
export type Kobo = bigint & { readonly __brand: "Kobo" };

export type Currency = "NGN";

export type EntryDirection = "DEBIT" | "CREDIT";

export type AccountOwnerType = "CUSTOMER" | "SYSTEM";

export type AccountKind = "AVAILABLE" | "PENDING" | "CLEARING" | "SETTLEMENT";

export type LedgerTxType =
  | "DEPOSIT"
  | "TRANSFER_HOLD"
  | "TRANSFER_SETTLE"
  | "TRANSFER_RELEASE"
  | "TRANSFER_LATE_REVERSAL"
  | "ADJUSTMENT";

export type TransferStatus =
  | "PENDING"
  | "PENDING_UNKNOWN"
  | "SUCCEEDED"
  | "FAILED"
  | "REVERSED";

export function toKobo(value: bigint | number | string): Kobo {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`Amount must be a safe integer in kobo, got: ${value}`);
    }
    return BigInt(value) as Kobo;
  }
  if (typeof value === "string") {
    if (!/^-?\d+$/.test(value.trim())) {
      throw new Error(`Amount string must represent an integer in kobo, got: "${value}"`);
    }
    return BigInt(value.trim()) as Kobo;
  }
  return value as Kobo;
}

export function assertPositiveKobo(value: bigint | number | string): Kobo {
  const kobo = toKobo(value);
  if (kobo <= 0n) {
    throw new Error(`Amount must be strictly positive kobo, got: ${kobo.toString()}`);
  }
  return kobo;
}

export function formatNaira(kobo: Kobo): string {
  const sign = kobo < 0n ? "-" : "";
  const abs = kobo < 0n ? -kobo : kobo;
  const naira = abs / 100n;
  const rem = (abs % 100n).toString().padStart(2, "0");
  return `${sign}₦${naira.toString()}.${rem}`;
}

export interface JournalEntryInput {
  accountId: string;
  currency: Currency;
  direction: EntryDirection;
  amountKobo: Kobo;
}

export interface PostTransactionInput {
  idempotencyKey: string;
  txType: LedgerTxType;
  reference: string;
  description?: string;
  reversesTxId?: string;
  entries: JournalEntryInput[];
}
