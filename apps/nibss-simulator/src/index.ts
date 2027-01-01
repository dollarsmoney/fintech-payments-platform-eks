import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { SettlementRecord, SimulationMode } from "@fintech/rail-adapter";

interface MockBankAccount {
  bankCode: string;
  accountNumber: string;
  accountName: string;
  balanceKobo: bigint;
}

interface SimTransaction {
  railReference: string;
  clientReference: string;
  destinationBankCode: string;
  destinationAccountNumber: string;
  currency: string;
  amountKobo: string;
  status: "SUCCESS" | "FAILED" | "PENDING" | "REVERSED";
  responseCode: string;
  reason?: string;
  settledAt: string;
}

export interface SimulatorOptions {
  defaultMode?: SimulationMode;
  webhookUrl?: string;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

export interface SimulatorApp {
  server: Server;
  setMode(mode: SimulationMode): void;
  getMode(): SimulationMode;
  resolvePending(clientReference: string, outcome: "SUCCESS" | "FAILED", reason?: string): void;
  getReceivingBalance(bankCode: string, accountNumber: string): bigint | undefined;
  triggerLateReversal(clientReference: string): Promise<void>;
  getSettlementRecords(): SettlementRecord[];
  reset(): void;
}

export function createSimulatorApp(options: SimulatorOptions = {}): SimulatorApp {
  let currentMode: SimulationMode = options.defaultMode ?? "success";
  const webhookUrl = options.webhookUrl;

  // Mock receiving bank accounts (completely separate from our wallet ledger)
  const bankAccounts = new Map<string, MockBankAccount>();
  const txByClientRef = new Map<string, SimTransaction>();

  function seedDefaultAccounts(): void {
    bankAccounts.clear();
    txByClientRef.clear();
    const seeds: MockBankAccount[] = [
      { bankCode: "044", accountNumber: "0123456789", accountName: "Bola Ade", balanceKobo: 0n },
      { bankCode: "058", accountNumber: "0987654321", accountName: "Chidi Okafor", balanceKobo: 0n },
      { bankCode: "011", accountNumber: "1122334455", accountName: "Zainab Musa", balanceKobo: 0n }
    ];
    for (const acc of seeds) {
      bankAccounts.set(`${acc.bankCode}:${acc.accountNumber}`, acc);
    }
  }
  seedDefaultAccounts();

  async function postWebhook(payload: Record<string, unknown>): Promise<void> {
    if (!webhookUrl) return;
    try {
      await fetch(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      });
    } catch {
      // Simulator ignores webhook delivery errors during isolated tests
    }
  }

  async function triggerLateReversal(clientReference: string): Promise<void> {
    const tx = txByClientRef.get(clientReference);
    if (!tx || tx.status !== "SUCCESS") return;
    tx.status = "REVERSED";
    tx.reason = "Late reversal from receiving bank";
    const key = `${tx.destinationBankCode}:${tx.destinationAccountNumber}`;
    const acc = bankAccounts.get(key);
    if (acc) {
      acc.balanceKobo -= BigInt(tx.amountKobo);
    }
    await postWebhook({
      provider: "nibss-simulator",
      eventId: `rev-${tx.railReference}`,
      eventType: "LATE_REVERSAL",
      railReference: tx.railReference,
      clientReference: tx.clientReference,
      reason: tx.reason
    });
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, { status: "ok", service: "nibss-simulator", mode: currentMode });
    }

    if (method === "POST" && url.pathname === "/admin/mode") {
      const body = await readJsonBody(req);
      const mode = String(body.mode) as SimulationMode;
      const valid: SimulationMode[] = ["success", "failure", "timeout", "duplicate", "late_reversal"];
      if (!valid.includes(mode)) {
        return sendJson(res, 400, { error: `Invalid mode: ${mode}` });
      }
      currentMode = mode;
      return sendJson(res, 200, { mode: currentMode });
    }

    if (method === "GET" && url.pathname === "/name-enquiry") {
      const bankCode = url.searchParams.get("bankCode") ?? "";
      const accountNumber = url.searchParams.get("accountNumber") ?? "";
      const acc = bankAccounts.get(`${bankCode}:${accountNumber}`);
      if (!acc) {
        return sendJson(res, 404, { error: "Account not found" });
      }
      return sendJson(res, 200, {
        bankCode: acc.bankCode,
        accountNumber: acc.accountNumber,
        accountName: acc.accountName
      });
    }

    if (method === "POST" && url.pathname === "/transfers") {
      const body = await readJsonBody(req);
      const clientReference = String(body.clientReference ?? "");
      const destinationBankCode = String(body.destinationBankCode ?? "");
      const destinationAccountNumber = String(body.destinationAccountNumber ?? "");
      const currency = String(body.currency ?? "NGN");
      const amountKobo = String(body.amountKobo ?? "0");
      const modeHeader = req.headers["x-sim-mode"];
      const mode = (typeof modeHeader === "string" ? modeHeader : currentMode) as SimulationMode;

      // Switch-side idempotency on clientReference
      const existing = txByClientRef.get(clientReference);
      if (existing) {
        return sendJson(res, 200, {
          status: existing.status,
          railReference: existing.railReference,
          responseCode: existing.responseCode,
          reason: existing.reason,
          duplicate: true
        });
      }

      const railReference = `SIM-${randomUUID().slice(0, 8).toUpperCase()}`;
      const now = new Date().toISOString();

      if (mode === "failure") {
        const tx: SimTransaction = {
          railReference,
          clientReference,
          destinationBankCode,
          destinationAccountNumber,
          currency,
          amountKobo,
          status: "FAILED",
          responseCode: "07",
          reason: "Simulated receiving bank rejection",
          settledAt: now
        };
        txByClientRef.set(clientReference, tx);
        return sendJson(res, 422, {
          status: "FAILED",
          railReference,
          responseCode: tx.responseCode,
          reason: tx.reason
        });
      }

      if (mode === "timeout") {
        // Simulates a request that reached the switch/bank and is pending while caller times out
        const tx: SimTransaction = {
          railReference,
          clientReference,
          destinationBankCode,
          destinationAccountNumber,
          currency,
          amountKobo,
          status: "PENDING",
          responseCode: "09",
          reason: "Simulated timeout - status unknown",
          settledAt: now
        };
        txByClientRef.set(clientReference, tx);
        return sendJson(res, 504, {
          status: "UNKNOWN",
          railReference,
          responseCode: "09",
          reason: tx.reason
        });
      }

      // success | duplicate | late_reversal all initially credit the receiving bank
      const acc = bankAccounts.get(`${destinationBankCode}:${destinationAccountNumber}`);
      if (acc) {
        acc.balanceKobo += BigInt(amountKobo);
      }

      const tx: SimTransaction = {
        railReference,
        clientReference,
        destinationBankCode,
        destinationAccountNumber,
        currency,
        amountKobo,
        status: "SUCCESS",
        responseCode: "00",
        settledAt: now
      };
      txByClientRef.set(clientReference, tx);

      if (mode === "duplicate") {
        // Fire two identical webhooks to test receiver deduplication
        const evt = {
          provider: "nibss-simulator",
          eventId: `ok-${railReference}`,
          eventType: "SUCCESS",
          railReference,
          clientReference
        };
        void postWebhook(evt);
        void postWebhook(evt);
      }

      if (mode === "late_reversal") {
        // Initial response is SUCCESS; caller or timer can triggerLateReversal()
        return sendJson(res, 200, {
          status: "SUCCESS",
          railReference,
          responseCode: "00",
          note: "late_reversal armed"
        });
      }

      return sendJson(res, 200, {
        status: "SUCCESS",
        railReference,
        responseCode: "00"
      });
    }

    const statusMatch = url.pathname.match(/^\/transfers\/([^/]+)\/status$/);
    if (method === "GET" && statusMatch) {
      const clientReference = decodeURIComponent(statusMatch[1]!);
      const tx = txByClientRef.get(clientReference);
      if (!tx) {
        return sendJson(res, 404, { error: "Transfer not found" });
      }
      return sendJson(res, 200, {
        status: tx.status,
        railReference: tx.railReference,
        responseCode: tx.responseCode,
        reason: tx.reason
      });
    }

    if (method === "GET" && url.pathname === "/settlement-file") {
      return sendJson(res, 200, {
        generatedAt: new Date().toISOString(),
        records: getSettlementRecords()
      });
    }

    return sendJson(res, 404, { error: "Not found" });
  });

  function getSettlementRecords(): SettlementRecord[] {
    const records: SettlementRecord[] = [];
    for (const tx of txByClientRef.values()) {
      if (tx.status === "PENDING") continue;
      records.push({
        railReference: tx.railReference,
        clientReference: tx.clientReference,
        destinationBankCode: tx.destinationBankCode,
        destinationAccountNumber: tx.destinationAccountNumber,
        currency: tx.currency,
        amountKobo: tx.amountKobo,
        status: tx.status === "SUCCESS" ? "SUCCEEDED" : tx.status,
        settledAt: tx.settledAt
      });
    }
    return records;
  }

  return {
    server,
    setMode(mode: SimulationMode) {
      currentMode = mode;
    },
    getMode() {
      return currentMode;
    },
    resolvePending(clientReference: string, outcome: "SUCCESS" | "FAILED", reason?: string) {
      const tx = txByClientRef.get(clientReference);
      if (!tx || tx.status !== "PENDING") return;
      tx.status = outcome;
      tx.responseCode = outcome === "SUCCESS" ? "00" : "07";
      tx.reason = reason;
      if (outcome === "SUCCESS") {
        const acc = bankAccounts.get(`${tx.destinationBankCode}:${tx.destinationAccountNumber}`);
        if (acc) {
          acc.balanceKobo += BigInt(tx.amountKobo);
        }
      }
    },
    getReceivingBalance(bankCode: string, accountNumber: string): bigint | undefined {
      return bankAccounts.get(`${bankCode}:${accountNumber}`)?.balanceKobo;
    },
    triggerLateReversal,
    getSettlementRecords,
    reset: seedDefaultAccounts
  };
}
