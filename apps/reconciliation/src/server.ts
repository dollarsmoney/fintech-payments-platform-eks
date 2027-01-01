import { createServer } from "node:http";
import { createPgClient } from "@fintech/db";
import { NibssSimulatorAdapter } from "@fintech/rail-adapter";
import { ReconciliationService } from "./index.js";

const port = Number(process.env.PORT ?? 4030);
const databaseUrl =
  process.env.DATABASE_URL ?? "postgresql://wallet:wallet@localhost:5432/wallet";
const simulatorUrl = process.env.NIBSS_SIMULATOR_URL ?? "http://localhost:4010";

const db = createPgClient(databaseUrl);
const rail = new NibssSimulatorAdapter(simulatorUrl);
const recon = new ReconciliationService(db, rail);

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ status: "ok", service: "reconciliation" }));
  }

  if (req.method === "POST" && url.pathname === "/reconciliation/run") {
    try {
      const date = url.searchParams.get("date") ?? undefined;
      const report = await recon.run(date);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(report));
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({ error: err instanceof Error ? err.message : "Reconciliation failed" })
      );
    }
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(port, () => {
  console.log(`reconciliation listening on :${port}`);
});
