import type { DbClient } from "@fintech/db";
import {
  TOPICS,
  type EventEnvelope,
  type EventPublisher,
  type TransferRequestedPayload
} from "@fintech/events";
import type { LedgerService } from "@fintech/ledger";
import type { RailAdapter, SimulationMode } from "@fintech/rail-adapter";

export interface OutboxRow {
  id: string;
  topic: string;
  partition_key: string;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export class OutboxRelay {
  constructor(
    private readonly db: DbClient,
    private readonly publisher: EventPublisher
  ) {}

  /**
   * Reads pending outbox rows committed with ledger changes, publishes them
   * to Kafka/Redpanda, and marks them PUBLISHED.
   */
  async flushOnce(batchSize: number = 50): Promise<EventEnvelope[]> {
    const res = await this.db.query(
      `SELECT id, topic, partition_key, event_type, payload, created_at
       FROM outbox_events
       WHERE status = 'PENDING'
       ORDER BY created_at ASC
       LIMIT $1`,
      [batchSize]
    );

    const published: EventEnvelope[] = [];
    for (const row of res.rows as unknown as OutboxRow[]) {
      const envelope: EventEnvelope = {
        eventId: row.id,
        topic: row.topic,
        partitionKey: row.partition_key,
        eventType: row.event_type,
        payload: row.payload,
        occurredAt: new Date(row.created_at).toISOString()
      };
      await this.publisher.publish(envelope);
      await this.db.query(
        `UPDATE outbox_events SET status = 'PUBLISHED', published_at = now() WHERE id = $1`,
        [row.id]
      );
      published.push(envelope);
    }
    return published;
  }
}

export class PayoutWorker {
  constructor(
    private readonly db: DbClient,
    private readonly ledger: LedgerService,
    private readonly rail: RailAdapter,
    private readonly publisher: EventPublisher
  ) {}

  /**
   * Idempotent consumer for transfer.requested events.
   * - Deduplicates via processed_events table.
   * - Calls RailAdapter.
   * - TIMEOUT / UNKNOWN keeps the hold (marks PENDING_UNKNOWN) and NEVER auto-refunds.
   * - Poison/unrecoverable errors are forwarded to transfers.requested.dlt.
   */
  async handleTransferRequested(
    event: EventEnvelope<TransferRequestedPayload>,
    options?: { modeOverride?: SimulationMode }
  ): Promise<"PROCESSED" | "DUPLICATE" | "DLT"> {
    // 1. Consumer idempotency check
    const claim = await this.db.query(
      `INSERT INTO processed_events (event_id, consumer_name)
       VALUES ($1, 'payout-worker')
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [event.eventId]
    );
    if (!claim.rows[0]) {
      return "DUPLICATE";
    }

    try {
      const p = event.payload;
      if (!p || !p.transferId || !p.clientReference || !p.amountKobo) {
        throw new Error("Malformed transfer.requested payload");
      }

      const outcome = await this.rail.initiateTransfer({
        clientReference: p.clientReference,
        destinationBankCode: p.destinationBankCode,
        destinationAccountNumber: p.destinationAccountNumber,
        destinationAccountName: p.destinationAccountName,
        currency: "NGN",
        amountKobo: p.amountKobo,
        modeOverride: options?.modeOverride
      });

      if (outcome.status === "SUCCESS") {
        await this.ledger.settleTransfer(p.transferId, outcome.railReference);
      } else if (outcome.status === "FAILED") {
        await this.ledger.failTransfer(p.transferId, outcome.reason, outcome.railReference);
      } else {
        // Timeout means unknown: keep hold and mark PENDING_UNKNOWN for status query.
        await this.ledger.markTransferUnknown(p.transferId, outcome.reason);
      }

      return "PROCESSED";
    } catch (err) {
      // Send poison message to Dead-Letter Topic (DLT) for ops inspection & replay
      await this.publisher.publish({
        eventId: `dlt-${event.eventId}`,
        topic: TOPICS.TRANSFERS_REQUESTED_DLT,
        partitionKey: event.partitionKey,
        eventType: "transfer.requested.dlt",
        payload: {
          originalEvent: event,
          error: err instanceof Error ? err.message : String(err)
        },
        occurredAt: new Date().toISOString()
      });
      return "DLT";
    }
  }

  /**
   * Status query loop (TSQ) for transfers stuck in PENDING_UNKNOWN.
   */
  async reconcileUnknownTransfers(): Promise<number> {
    const res = await this.db.query<{ id: string; client_reference: string }>(
      `SELECT id, client_reference FROM transfers WHERE status = 'PENDING_UNKNOWN'`
    );
    let resolved = 0;

    for (const row of res.rows) {
      const outcome = await this.rail.queryStatus(row.client_reference);
      if (outcome.status === "SUCCESS") {
        await this.ledger.settleTransfer(row.id, outcome.railReference);
        resolved += 1;
      } else if (outcome.status === "FAILED") {
        await this.ledger.failTransfer(row.id, outcome.reason, outcome.railReference);
        resolved += 1;
      }
      // If still UNKNOWN, keep the hold and leave it PENDING_UNKNOWN
    }
    return resolved;
  }
}
