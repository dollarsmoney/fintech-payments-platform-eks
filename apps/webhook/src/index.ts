import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DbClient } from "@fintech/db";
import type { LedgerService } from "@fintech/ledger";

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

export function createWebhookServer(deps: { db: DbClient; ledger: LedgerService }): Server {
  const { db, ledger } = deps;

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, { status: "ok", service: "webhook" });
    }

    if (method === "POST" && url.pathname === "/webhooks/nibss") {
      const body = await readJsonBody(req);
      const provider = String(body.provider ?? "nibss-simulator");
      const eventId = String(body.eventId ?? "");
      const eventType = String(body.eventType ?? "");
      const railReference = body.railReference ? String(body.railReference) : null;
      const clientReference = body.clientReference ? String(body.clientReference) : null;
      const reason = body.reason ? String(body.reason) : "Webhook notification";

      if (!eventId || !eventType) {
        return sendJson(res, 400, { error: "eventId and eventType are required" });
      }

      // Deduplicate webhook delivery in webhook_inbox
      const inserted = await db.query(
        `INSERT INTO webhook_inbox (provider, event_id, event_type, rail_reference, payload)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (provider, event_id) DO NOTHING
         RETURNING event_id`,
        [provider, eventId, eventType, railReference, JSON.stringify(body)]
      );

      if (!inserted.rows[0]) {
        return sendJson(res, 200, { status: "duplicate_ignored", eventId });
      }

      // Find transfer by railReference or clientReference
      const transferRes = await db.query<{ id: string }>(
        `SELECT id FROM transfers
         WHERE ($1::text IS NOT NULL AND rail_reference = $1)
            OR ($2::text IS NOT NULL AND client_reference = $2)
         LIMIT 1`,
        [railReference, clientReference]
      );
      const transferRow = transferRes.rows[0];
      if (!transferRow) {
        return sendJson(res, 202, { status: "recorded_unmatched", eventId });
      }

      if (eventType === "SUCCESS" && railReference) {
        await ledger.settleTransfer(transferRow.id, railReference);
      } else if (eventType === "FAILED") {
        await ledger.failTransfer(transferRow.id, reason, railReference ?? undefined);
      } else if (eventType === "LATE_REVERSAL") {
        await ledger.reverseSettledTransfer(transferRow.id, reason, railReference ?? undefined);
      }

      return sendJson(res, 200, { status: "processed", eventId, eventType });
    }

    return sendJson(res, 404, { error: "Not found" });
  });
}
