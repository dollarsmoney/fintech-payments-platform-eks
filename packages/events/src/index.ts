import { Kafka, type Consumer, type Producer } from "kafkajs";

export const TOPICS = {
  TRANSFERS_REQUESTED: "transfers.requested",
  TRANSFERS_REQUESTED_DLT: "transfers.requested.dlt"
} as const;

export interface TransferRequestedPayload {
  transferId: string;
  clientReference: string;
  destinationBankCode: string;
  destinationAccountNumber: string;
  destinationAccountName: string;
  currency: string;
  amountKobo: string;
}

export interface EventEnvelope<T = Record<string, unknown>> {
  eventId: string;
  topic: string;
  partitionKey: string;
  eventType: string;
  payload: T;
  occurredAt: string;
}

export interface EventPublisher {
  publish(event: EventEnvelope): Promise<void>;
}

/**
 * Simple in-memory event bus for fast local/integration tests.
 */
export class InMemoryEventBus implements EventPublisher {
  readonly published: EventEnvelope[] = [];
  readonly dlt: EventEnvelope[] = [];

  async publish(event: EventEnvelope): Promise<void> {
    this.published.push(event);
    if (event.topic === TOPICS.TRANSFERS_REQUESTED_DLT) {
      this.dlt.push(event);
    }
  }
}

/**
 * Kafka / Redpanda publisher backed by KafkaJS.
 */
export class KafkaEventPublisher implements EventPublisher {
  private readonly producer: Producer;
  private connected = false;

  constructor(brokers: string[], clientId: string) {
    const kafka = new Kafka({ clientId, brokers });
    this.producer = kafka.producer();
  }

  async connect(): Promise<void> {
    if (!this.connected) {
      await this.producer.connect();
      this.connected = true;
    }
  }

  async publish(event: EventEnvelope): Promise<void> {
    await this.connect();
    await this.producer.send({
      topic: event.topic,
      messages: [
        {
          key: event.partitionKey,
          value: JSON.stringify(event),
          headers: {
            "event-id": event.eventId,
            "event-type": event.eventType
          }
        }
      ]
    });
  }

  async disconnect(): Promise<void> {
    if (this.connected) {
      await this.producer.disconnect();
      this.connected = false;
    }
  }
}

export function createKafkaConsumer(brokers: string[], clientId: string, groupId: string): Consumer {
  const kafka = new Kafka({ clientId, brokers });
  return kafka.consumer({ groupId });
}
