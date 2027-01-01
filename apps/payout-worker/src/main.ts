import { createPgClient } from "@fintech/db";
import {
  createKafkaConsumer,
  KafkaEventPublisher,
  TOPICS,
  type EventEnvelope,
  type TransferRequestedPayload
} from "@fintech/events";
import { LedgerService } from "@fintech/ledger";
import { NibssSimulatorAdapter } from "@fintech/rail-adapter";
import { OutboxRelay, PayoutWorker } from "./index.js";

const databaseUrl =
  process.env.DATABASE_URL ?? "postgresql://wallet:wallet@localhost:5432/wallet";
const brokers = (process.env.KAFKA_BROKERS ?? "localhost:19092").split(",");
const simulatorUrl = process.env.NIBSS_SIMULATOR_URL ?? "http://localhost:4010";

const db = createPgClient(databaseUrl);
const ledger = new LedgerService(db);
const rail = new NibssSimulatorAdapter(simulatorUrl);
const publisher = new KafkaEventPublisher(brokers, "payout-worker");
const relay = new OutboxRelay(db, publisher);
const worker = new PayoutWorker(db, ledger, rail, publisher);

async function main(): Promise<void> {
  await publisher.connect();
  const consumer = createKafkaConsumer(brokers, "payout-worker", "payout-worker-group");
  await consumer.connect();
  await consumer.subscribe({ topic: TOPICS.TRANSFERS_REQUESTED, fromBeginning: false });

  // Periodically flush transactional outbox -> Kafka and query PENDING_UNKNOWN transfers
  setInterval(() => {
    void relay.flushOnce().catch((err) => console.error("outbox relay error:", err));
  }, 1000);
  setInterval(() => {
    void worker.reconcileUnknownTransfers().catch((err) => console.error("tsq error:", err));
  }, 5000);

  await consumer.run({
    eachMessage: async ({ message }) => {
      if (!message.value) return;
      const event = JSON.parse(message.value.toString("utf8")) as EventEnvelope<TransferRequestedPayload>;
      await worker.handleTransferRequested(event);
    }
  });
  console.log("payout-worker running");
}

void main();
