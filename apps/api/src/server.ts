import { createPgClient } from "@fintech/db";
import { LedgerService } from "@fintech/ledger";
import { NibssSimulatorAdapter } from "@fintech/rail-adapter";
import { createApiServer } from "./index.js";

const port = Number(process.env.PORT ?? 4000);
const databaseUrl =
  process.env.DATABASE_URL ?? "postgresql://wallet:wallet@localhost:5432/wallet";
const simulatorUrl = process.env.NIBSS_SIMULATOR_URL ?? "http://localhost:4010";

const db = createPgClient(databaseUrl);
const ledger = new LedgerService(db);
const rail = new NibssSimulatorAdapter(simulatorUrl);

const server = createApiServer({ ledger, rail });
server.listen(port, () => {
  console.log(`api listening on :${port}`);
});
