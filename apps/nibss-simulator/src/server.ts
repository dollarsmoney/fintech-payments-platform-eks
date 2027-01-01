import type { SimulationMode } from "@fintech/rail-adapter";
import { createSimulatorApp } from "./index.js";

const port = Number(process.env.PORT ?? 4010);
const defaultMode = (process.env.SIM_MODE ?? "success") as SimulationMode;
const webhookUrl = process.env.WEBHOOK_URL;

const app = createSimulatorApp({ defaultMode, webhookUrl });
app.server.listen(port, () => {
  console.log(`nibss-simulator listening on :${port} (mode=${defaultMode})`);
});
