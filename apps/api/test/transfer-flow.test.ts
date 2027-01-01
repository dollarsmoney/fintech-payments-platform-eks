import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { loadMigrationSql, type DbClient, type DbExecutor, type QueryResult, type QueryResultRow } from "@fintech/db";
import { InMemoryEventBus, TOPICS, type EventEnvelope, type TransferRequestedPayload } from "@fintech/events";
import { LedgerService } from "@fintech/ledger";
import { createSimulatorApp, type SimulatorApp } from "@fintech/nibss-simulator";
import { OutboxRelay, PayoutWorker } from "@fintech/payout-worker";
import { NibssSimulatorAdapter } from "@fintech/rail-adapter";
import { createWebhookServer } from "@fintech/webhook";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiServer } from "../src/index.js";

async function createTestDb(): Promise<DbClient> {
  const pg = new PGlite();
  const sql = await loadMigrationSql("0001_ledger.sql");
  await pg.exec(sql);
  let mutex: Promise<void> = Promise.resolve();

  const wrapQuery = async <T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: readonly unknown[]
  ): Promise<QueryResult<T>> => {
    const res = await pg.query<T>(text, params as unknown[] | undefined);
    return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
  };

  return {
    query: wrapQuery,
    async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      let release!: () => void;
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      const prev = mutex;
      mutex = prev.then(() => next);
      await prev;

      try {
        await pg.exec("BEGIN");
        const result = await fn({ query: wrapQuery });
        await pg.exec("COMMIT");
        return result;
      } catch (err) {
        await pg.exec("ROLLBACK");
        throw err;
      } finally {
        release();
      }
    },
    async close(): Promise<void> {
      await pg.close();
    }
  };
}

function listenOnRandomPort(server: { listen: (port: number, cb: () => void) => void; address: () => unknown }): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

describe("End-to-end NIP-style transfer flow", () => {
  let db: DbClient;
  let ledger: LedgerService;
  let eventBus: InMemoryEventBus;
  let sim: SimulatorApp;
  let simUrl: string;
  let webhookUrl: string;
  let apiUrl: string;
  let apiServer: ReturnType<typeof createApiServer>;
  let webhookServer: ReturnType<typeof createWebhookServer>;
  let relay: OutboxRelay;
  let worker: PayoutWorker;

  beforeEach(async () => {
    db = await createTestDb();
    ledger = new LedgerService(db);
    eventBus = new InMemoryEventBus();

    webhookServer = createWebhookServer({ db, ledger });
    webhookUrl = await listenOnRandomPort(webhookServer);

    sim = createSimulatorApp({ defaultMode: "success", webhookUrl: `${webhookUrl}/webhooks/nibss` });
    simUrl = await listenOnRandomPort(sim.server);

    const rail = new NibssSimulatorAdapter(simUrl, 2000);
    apiServer = createApiServer({ ledger, rail });
    apiUrl = await listenOnRandomPort(apiServer);

    relay = new OutboxRelay(db, eventBus);
    worker = new PayoutWorker(db, ledger, rail, eventBus);

    // Create Ada's wallet funded with ₦10,000.00 (1,000,000 kobo)
    await fetch(`${apiUrl}/accounts`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "ada-init" },
      body: JSON.stringify({ customerId: "ada", initialDepositKobo: "1000000" })
    });
  });

  afterEach(async () => {
    apiServer.close();
    webhookServer.close();
    sim.server.close();
    await db.close();
  });

  it("completes happy path: name enquiry -> hold -> outbox -> payout -> settle -> settlement file", async () => {
    // 1. Name enquiry
    const neRes = await fetch(`${apiUrl}/name-enquiry?bankCode=044&accountNumber=0123456789`);
    expect(neRes.status).toBe(200);
    const ne = (await neRes.json()) as { accountName: string };
    expect(ne.accountName).toBe("Bola Ade");

    // 2. Initiate transfer (202 Accepted, funds held)
    const txRes = await fetch(`${apiUrl}/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "xfer-happy-1" },
      body: JSON.stringify({
        customerId: "ada",
        destinationBankCode: "044",
        destinationAccountNumber: "0123456789",
        destinationAccountName: ne.accountName,
        amountKobo: "250000"
      })
    });
    expect(txRes.status).toBe(202);
    const created = (await txRes.json()) as { transferId: string; clientReference: string; status: string };
    expect(created.status).toBe("PENDING");

    // Verify Ada's hold immediately
    const midBal = (await (await fetch(`${apiUrl}/accounts/ada/balance`)).json()) as {
      availableKobo: string;
      pendingKobo: string;
    };
    expect(midBal.availableKobo).toBe("750000");
    expect(midBal.pendingKobo).toBe("250000");

    // 3. Flush transactional outbox and process event
    const events = await relay.flushOnce();
    expect(events).toHaveLength(1);
    const res = await worker.handleTransferRequested(events[0] as EventEnvelope<TransferRequestedPayload>);
    expect(res).toBe("PROCESSED");

    // 4. Verify transfer settled & Bola's mock bank account credited
    const finalTx = await ledger.getTransfer(created.transferId);
    expect(finalTx.status).toBe("SUCCEEDED");
    expect(finalTx.railReference).toMatch(/^SIM-/);
    expect(sim.getReceivingBalance("044", "0123456789")).toBe(250_000n);

    // 5. Settlement file contains this transfer
    const settlement = sim.getSettlementRecords();
    expect(settlement).toHaveLength(1);
    expect(settlement[0]?.clientReference).toBe(created.clientReference);
    expect(settlement[0]?.status).toBe("SUCCEEDED");
    expect(settlement[0]?.amountKobo).toBe("250000");
  });

  it("releases hold via reversal on explicit simulator failure", async () => {
    sim.setMode("failure");

    const txRes = await fetch(`${apiUrl}/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "xfer-fail-1" },
      body: JSON.stringify({
        customerId: "ada",
        destinationBankCode: "044",
        destinationAccountNumber: "0123456789",
        destinationAccountName: "Bola Ade",
        amountKobo: "250000"
      })
    });
    const created = (await txRes.json()) as { transferId: string };
    const [evt] = await relay.flushOnce();
    await worker.handleTransferRequested(evt as EventEnvelope<TransferRequestedPayload>);

    const finalTx = await ledger.getTransfer(created.transferId);
    expect(finalTx.status).toBe("FAILED");

    const bal = (await (await fetch(`${apiUrl}/accounts/ada/balance`)).json()) as {
      availableKobo: string;
      pendingKobo: string;
    };
    expect(bal.availableKobo).toBe("1000000");
    expect(bal.pendingKobo).toBe("0");
    expect(sim.getReceivingBalance("044", "0123456789")).toBe(0n);
  });

  it("keeps hold on timeout (PENDING_UNKNOWN) and resolves via status query", async () => {
    sim.setMode("timeout");

    const txRes = await fetch(`${apiUrl}/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "xfer-timeout-1" },
      body: JSON.stringify({
        customerId: "ada",
        destinationBankCode: "044",
        destinationAccountNumber: "0123456789",
        destinationAccountName: "Bola Ade",
        amountKobo: "300000"
      })
    });
    const created = (await txRes.json()) as { transferId: string; clientReference: string };
    const [evt] = await relay.flushOnce();
    await worker.handleTransferRequested(evt as EventEnvelope<TransferRequestedPayload>);

    // After timeout: status MUST be PENDING_UNKNOWN and funds MUST stay held
    const afterTimeout = await ledger.getTransfer(created.transferId);
    expect(afterTimeout.status).toBe("PENDING_UNKNOWN");

    const heldBal = (await (await fetch(`${apiUrl}/accounts/ada/balance`)).json()) as {
      availableKobo: string;
      pendingKobo: string;
    };
    expect(heldBal.availableKobo).toBe("700000");
    expect(heldBal.pendingKobo).toBe("300000");

    // TSQ while still pending leaves it unknown
    expect(await worker.reconcileUnknownTransfers()).toBe(0);

    // Simulator resolves as SUCCESS behind the scenes -> next TSQ settles
    sim.resolvePending(created.clientReference, "SUCCESS");
    expect(await worker.reconcileUnknownTransfers()).toBe(1);

    const settled = await ledger.getTransfer(created.transferId);
    expect(settled.status).toBe("SUCCEEDED");
    expect(sim.getReceivingBalance("044", "0123456789")).toBe(300_000n);
  });

  it("ignores duplicate Kafka events and duplicate webhooks safely", async () => {
    const txRes = await fetch(`${apiUrl}/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "xfer-dup-1" },
      body: JSON.stringify({
        customerId: "ada",
        destinationBankCode: "044",
        destinationAccountNumber: "0123456789",
        destinationAccountName: "Bola Ade",
        amountKobo: "200000"
      })
    });
    const created = (await txRes.json()) as { transferId: string; clientReference: string };
    const [evt] = await relay.flushOnce();
    const typedEvt = evt as EventEnvelope<TransferRequestedPayload>;

    expect(await worker.handleTransferRequested(typedEvt)).toBe("PROCESSED");
    expect(await worker.handleTransferRequested(typedEvt)).toBe("DUPLICATE");

    const tx = await ledger.getTransfer(created.transferId);
    const webhookBody = JSON.stringify({
      provider: "nibss-simulator",
      eventId: "wh-dup-1",
      eventType: "SUCCESS",
      railReference: tx.railReference,
      clientReference: created.clientReference
    });
    const w1 = await fetch(`${webhookUrl}/webhooks/nibss`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: webhookBody
    });
    const w2 = await fetch(`${webhookUrl}/webhooks/nibss`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: webhookBody
    });
    expect((await w1.json()) as { status: string }).toMatchObject({ status: "processed" });
    expect((await w2.json()) as { status: string }).toMatchObject({ status: "duplicate_ignored" });

    const bal = (await (await fetch(`${apiUrl}/accounts/ada/balance`)).json()) as {
      availableKobo: string;
      pendingKobo: string;
    };
    expect(bal.availableKobo).toBe("800000");
    expect(bal.pendingKobo).toBe("0");
  });

  it("handles late reversal webhook after transfer already succeeded", async () => {
    sim.setMode("late_reversal");

    const txRes = await fetch(`${apiUrl}/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "xfer-late-1" },
      body: JSON.stringify({
        customerId: "ada",
        destinationBankCode: "044",
        destinationAccountNumber: "0123456789",
        destinationAccountName: "Bola Ade",
        amountKobo: "400000"
      })
    });
    const created = (await txRes.json()) as { transferId: string; clientReference: string };
    const [evt] = await relay.flushOnce();
    await worker.handleTransferRequested(evt as EventEnvelope<TransferRequestedPayload>);

    expect((await ledger.getTransfer(created.transferId)).status).toBe("SUCCEEDED");
    expect(sim.getReceivingBalance("044", "0123456789")).toBe(400_000n);

    // Later, simulator triggers a late reversal webhook
    await sim.triggerLateReversal(created.clientReference);

    expect((await ledger.getTransfer(created.transferId)).status).toBe("REVERSED");
    expect(sim.getReceivingBalance("044", "0123456789")).toBe(0n);

    const bal = (await (await fetch(`${apiUrl}/accounts/ada/balance`)).json()) as {
      availableKobo: string;
      pendingKobo: string;
    };
    expect(bal.availableKobo).toBe("1000000");
    expect(bal.pendingKobo).toBe("0");
  });

  it("routes malformed poison messages to the dead-letter topic (DLT)", async () => {
    const poison: EventEnvelope<TransferRequestedPayload> = {
      eventId: "poison-1",
      topic: TOPICS.TRANSFERS_REQUESTED,
      partitionKey: "bad",
      eventType: "transfer.requested",
      payload: {} as TransferRequestedPayload,
      occurredAt: new Date().toISOString()
    };

    const result = await worker.handleTransferRequested(poison);
    expect(result).toBe("DLT");
    expect(eventBus.dlt).toHaveLength(1);
    expect(eventBus.dlt[0]?.topic).toBe(TOPICS.TRANSFERS_REQUESTED_DLT);
  });
});
