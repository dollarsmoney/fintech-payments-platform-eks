import type { Currency } from "@fintech/types";

export type SimulationMode = "success" | "failure" | "timeout" | "duplicate" | "late_reversal";

export interface NameEnquiryRequest {
  bankCode: string;
  accountNumber: string;
}

export interface NameEnquiryResponse {
  found: boolean;
  bankCode: string;
  accountNumber: string;
  accountName?: string;
}

export interface RailTransferRequest {
  clientReference: string;
  destinationBankCode: string;
  destinationAccountNumber: string;
  destinationAccountName: string;
  currency: Currency;
  amountKobo: string;
  modeOverride?: SimulationMode;
}

export type RailTransferOutcome =
  | { status: "SUCCESS"; railReference: string; responseCode: string }
  | { status: "FAILED"; railReference?: string; responseCode: string; reason: string }
  | { status: "UNKNOWN"; railReference?: string; reason: string };

export interface SettlementRecord {
  railReference: string;
  clientReference: string;
  destinationBankCode: string;
  destinationAccountNumber: string;
  currency: string;
  amountKobo: string;
  status: "SUCCEEDED" | "FAILED" | "REVERSED";
  settledAt: string;
}

/**
 * Replaceable boundary between our wallet core and any payment rail.
 * Today backed by nibss-simulator (NOT the private NIBSS specification).
 * Later can be swapped for a real sponsor bank or licensed payment provider.
 */


export interface RailAdapter {
  nameEnquiry(req: NameEnquiryRequest): Promise<NameEnquiryResponse>;
  initiateTransfer(req: RailTransferRequest): Promise<RailTransferOutcome>;
  queryStatus(clientReference: string): Promise<RailTransferOutcome>;
  fetchSettlementFile(date?: string): Promise<SettlementRecord[]>;
}

export class NibssSimulatorAdapter implements RailAdapter {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number = 2500
  ) {}

  async nameEnquiry(req: NameEnquiryRequest): Promise<NameEnquiryResponse> {
    const url = new URL("/name-enquiry", this.baseUrl);
    url.searchParams.set("bankCode", req.bankCode);
    url.searchParams.set("accountNumber", req.accountNumber);

    const res = await this.fetchWithTimeout(url.toString(), { method: "GET" });
    if (res.status === 404) {
      return { found: false, bankCode: req.bankCode, accountNumber: req.accountNumber };
    }
    if (!res.ok) {
      throw new Error(`Name enquiry failed with HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
      bankCode: string;
      accountNumber: string;
      accountName: string;
    };
    return {
      found: true,
      bankCode: body.bankCode,
      accountNumber: body.accountNumber,
      accountName: body.accountName
    };
  }

  async initiateTransfer(req: RailTransferRequest): Promise<RailTransferOutcome> {
    const headers: Record<string, string> = {
      "content-type": "application/json"
    };
    if (req.modeOverride) {
      headers["x-sim-mode"] = req.modeOverride;
    }

    try {
      const res = await this.fetchWithTimeout(new URL("/transfers", this.baseUrl).toString(), {
        method: "POST",
        headers,
        body: JSON.stringify({
          clientReference: req.clientReference,
          destinationBankCode: req.destinationBankCode,
          destinationAccountNumber: req.destinationAccountNumber,
          destinationAccountName: req.destinationAccountName,
          currency: req.currency,
          amountKobo: req.amountKobo
        })
      });

      if (res.status === 504 || res.status === 408) {
        return { status: "UNKNOWN", reason: `Rail returned HTTP ${res.status}` };
      }

      const body = (await res.json()) as {
        status: string;
        railReference?: string;
        responseCode?: string;
        reason?: string;
      };

      if (res.ok && body.status === "SUCCESS" && body.railReference) {
        return {
          status: "SUCCESS",
          railReference: body.railReference,
          responseCode: body.responseCode ?? "00"
        };
      }

      if (body.status === "FAILED") {
        return {
          status: "FAILED",
          railReference: body.railReference,
          responseCode: body.responseCode ?? "99",
          reason: body.reason ?? "Rejected by rail"
        };
      }

      return {
        status: "UNKNOWN",
        railReference: body.railReference,
        reason: body.reason ?? `Unexpected rail status: ${body.status}`
      };
    } catch (err) {
      // Any timeout or network error MUST be treated as UNKNOWN (never auto-refund)
      return {
        status: "UNKNOWN",
        reason: err instanceof Error ? err.message : "Network error calling rail"
      };
    }
  }

  async queryStatus(clientReference: string): Promise<RailTransferOutcome> {
    try {
      const url = new URL(`/transfers/${encodeURIComponent(clientReference)}/status`, this.baseUrl);
      const res = await this.fetchWithTimeout(url.toString(), { method: "GET" });

      if (res.status === 404) {
        return { status: "UNKNOWN", reason: "Transaction not yet visible on rail" };
      }
      if (!res.ok) {
        return { status: "UNKNOWN", reason: `Status query returned HTTP ${res.status}` };
      }

      const body = (await res.json()) as {
        status: string;
        railReference?: string;
        responseCode?: string;
        reason?: string;
      };

      if (body.status === "SUCCESS" && body.railReference) {
        return {
          status: "SUCCESS",
          railReference: body.railReference,
          responseCode: body.responseCode ?? "00"
        };
      }
      if (body.status === "FAILED") {
        return {
          status: "FAILED",
          railReference: body.railReference,
          responseCode: body.responseCode ?? "99",
          reason: body.reason ?? "Confirmed failure"
        };
      }
      return {
        status: "UNKNOWN",
        railReference: body.railReference,
        reason: body.reason ?? "Still pending"
      };
    } catch (err) {
      return {
        status: "UNKNOWN",
        reason: err instanceof Error ? err.message : "Network error during status query"
      };
    }
  }

  async fetchSettlementFile(date?: string): Promise<SettlementRecord[]> {
    const url = new URL("/settlement-file", this.baseUrl);
    if (date) {
      url.searchParams.set("date", date);
    }
    const res = await this.fetchWithTimeout(url.toString(), { method: "GET" });
    if (!res.ok) {
      throw new Error(`Failed to fetch settlement file: HTTP ${res.status}`);
    }
    const body = (await res.json()) as { records: SettlementRecord[] };
    return body.records;
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }
}
