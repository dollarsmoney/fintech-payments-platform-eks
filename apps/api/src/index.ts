import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  AccountNotFoundError,
  InsufficientFundsError,
  LedgerService,
  TransferNotFoundError
} from "@fintech/ledger";
import type { RailAdapter } from "@fintech/rail-adapter";
import { assertPositiveKobo, toKobo } from "@fintech/types";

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

export function createApiServer(deps: { ledger: LedgerService; rail: RailAdapter }): Server {
  const { ledger, rail } = deps;

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";

    try {
      if (method === "GET" && url.pathname === "/health") {
        return sendJson(res, 200, { status: "ok", service: "api" });
      }

      if (method === "POST" && url.pathname === "/accounts") {
        const body = await readJsonBody(req);
        const customerId = String(body.customerId ?? "").trim();
        if (!customerId) {
          return sendJson(res, 400, { error: "customerId is required" });
        }
        await ledger.ensureSystemAccounts("NGN");
        const wallet = await ledger.ensureCustomerWallet(customerId, "NGN");

        if (body.initialDepositKobo !== undefined) {
          const idempotencyKey =
            typeof req.headers["idempotency-key"] === "string"
              ? req.headers["idempotency-key"]
              : `init-dep:${customerId}:${randomUUID()}`;
          await ledger.deposit({
            idempotencyKey,
            customerId,
            amountKobo: assertPositiveKobo(String(body.initialDepositKobo)),
            reference: `INIT-${customerId}`
          });
        }

        const balance = await ledger.getBalance(wallet.available.id, "NGN");
        return sendJson(res, 201, {
          customerId,
          availableAccountId: wallet.available.id,
          pendingAccountId: wallet.pending.id,
          availableKobo: balance.toString()
        });
      }

      const balMatch = url.pathname.match(/^\/accounts\/([^/]+)\/balance$/);
      if (method === "GET" && balMatch) {
        const customerId = decodeURIComponent(balMatch[1]!);
        const available = await ledger.getAccountByCode(`customer:${customerId}:available`);
        const pending = await ledger.getAccountByCode(`customer:${customerId}:pending`);
        const [availableKobo, pendingKobo] = await Promise.all([
          ledger.getBalance(available.id, "NGN"),
          ledger.getBalance(pending.id, "NGN")
        ]);
        return sendJson(res, 200, {
          customerId,
          currency: "NGN",
          availableKobo: availableKobo.toString(),
          pendingKobo: pendingKobo.toString()
        });
      }

      if (method === "GET" && url.pathname === "/name-enquiry") {
        const bankCode = url.searchParams.get("bankCode") ?? "";
        const accountNumber = url.searchParams.get("accountNumber") ?? "";
        if (!bankCode || !accountNumber) {
          return sendJson(res, 400, { error: "bankCode and accountNumber are required" });
        }
        const enquiry = await rail.nameEnquiry({ bankCode, accountNumber });
        if (!enquiry.found) {
          return sendJson(res, 404, { error: "Recipient account not found" });
        }
        return sendJson(res, 200, enquiry);
      }

      if (method === "POST" && url.pathname === "/transfers") {
        const idempotencyKey = req.headers["idempotency-key"];
        if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
          return sendJson(res, 400, { error: "Idempotency-Key header is required" });
        }
        const body = await readJsonBody(req);
        const customerId = String(body.customerId ?? "").trim();
        const destinationBankCode = String(body.destinationBankCode ?? "").trim();
        const destinationAccountNumber = String(body.destinationAccountNumber ?? "").trim();
        const destinationAccountName = String(body.destinationAccountName ?? "").trim();
        const amountKobo = assertPositiveKobo(toKobo(body.amountKobo as string | number));
        const clientReference =
          typeof body.clientReference === "string" && body.clientReference.trim()
            ? body.clientReference.trim()
            : `CLI-${randomUUID().slice(0, 12).toUpperCase()}`;

        const result = await ledger.initiateTransferHold({
          idempotencyKey: idempotencyKey.trim(),
          clientReference,
          customerId,
          destinationBankCode,
          destinationAccountNumber,
          destinationAccountName,
          currency: "NGN",
          amountKobo
        });

        return sendJson(res, 202, {
          transferId: result.transfer.id,
          clientReference: result.transfer.clientReference,
          status: result.transfer.status,
          amountKobo: result.transfer.amountKobo.toString(),
          replayed: result.replayed
        });
      }

      const txMatch = url.pathname.match(/^\/transfers\/([^/]+)$/);
      if (method === "GET" && txMatch) {
        const transferId = decodeURIComponent(txMatch[1]!);
        const transfer = await ledger.getTransfer(transferId);
        return sendJson(res, 200, {
          ...transfer,
          amountKobo: transfer.amountKobo.toString()
        });
      }

      return sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      if (err instanceof InsufficientFundsError) {
        return sendJson(res, 422, { error: err.message, code: err.code });
      }
      if (err instanceof AccountNotFoundError || err instanceof TransferNotFoundError) {
        return sendJson(res, 404, { error: err.message, code: err.code });
      }
      return sendJson(res, 400, {
        error: err instanceof Error ? err.message : "Bad request"
      });
    }
  });
}
