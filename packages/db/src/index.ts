import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, type PoolConfig } from "pg";

export interface QueryResultRow {
  [column: string]: unknown;
}

export interface QueryResult<T extends QueryResultRow = QueryResultRow> {
  rows: T[];
  rowCount: number | null;
}

export interface DbExecutor {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: readonly unknown[]
  ): Promise<QueryResult<T>>;
}

export interface DbClient extends DbExecutor {
  withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * Production / Docker Compose PostgreSQL adapter backed by pg.Pool.
 */
export function createPgClient(config: PoolConfig | string): DbClient {
  const pool = typeof config === "string" ? new Pool({ connectionString: config }) : new Pool(config);

  return {
    async query<T extends QueryResultRow = QueryResultRow>(
      text: string,
      params?: readonly unknown[]
    ): Promise<QueryResult<T>> {
      const res = await pool.query<T>(text, params as unknown[] | undefined);
      return { rows: res.rows, rowCount: res.rowCount };
    },

    async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn({
          async query<R extends QueryResultRow = QueryResultRow>(
            text: string,
            params?: readonly unknown[]
          ): Promise<QueryResult<R>> {
            const res = await client.query<R>(text, params as unknown[] | undefined);
            return { rows: res.rows, rowCount: res.rowCount };
          }
        });
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async close(): Promise<void> {
      await pool.end();
    }
  };
}

export async function loadMigrationSql(filename: string): Promise<string> {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const migrationPath = resolve(currentDir, "..", "migrations", filename);
  return readFile(migrationPath, "utf8");
}

export interface OutboxEventInput {
  id?: string;
  topic: string;
  partitionKey: string;
  eventType: string;
  payload: Record<string, unknown>;
}

export async function enqueueOutboxEvent(
  tx: DbExecutor,
  event: OutboxEventInput
): Promise<string> {
  const res = await tx.query<{ id: string }>(
    `INSERT INTO outbox_events (id, topic, partition_key, event_type, payload)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5::jsonb)
     RETURNING id`,
    [event.id ?? null, event.topic, event.partitionKey, event.eventType, JSON.stringify(event.payload)]
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error("Failed to insert outbox event");
  }
  return row.id;
}
