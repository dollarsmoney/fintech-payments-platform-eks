import { createPgClient } from "@fintech/db";
import { LedgerService } from "@fintech/ledger";
import { createWebhookServer } from "./index.js";

const port = Number(process.env.PORT ?? 4020);
const databaseUrl =
  process.env.DATABASE_URL ?? "postgresql://wallet:wallet@localhost:5432/wallet";

const db = createPgClient(databaseUrl);
const ledger = new LedgerService(db);

const server = createWebhookServer({ db, ledger });
server.listen(port, () => {
  console.log(`webhook listening on :${port}`);
});
