import {
  DurableObject,
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";

export interface EtlEventRecord {
  eventId: string;
  tenant: string;
  ts: string;
  category: string;
  amount: number;
}

export interface EtlWorkflowParams {
  batchId: string;
  stagingKey: string;
  simulateTransientFailures: number;
}

export interface EtlEnv {
  INGEST_DEDUPE_DO: DurableObjectNamespace<BatchDedupeDO>;
  CATALOG_DB: D1Database;
  LAKE_R2: R2Bucket;
  ETL_QUEUE: Queue<{ batchId: string; stagingKey: string }>;
  ETL_WORKFLOW: Workflow<EtlWorkflowParams>;
}

let etlDbReady: Promise<void> | null = null;
export async function ensureEtlSchema(db: D1Database): Promise<void> {
  if (!etlDbReady) {
    etlDbReady = (async () => {
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS batches (
            batch_id TEXT PRIMARY KEY,
            status TEXT NOT NULL,
            accepted_count INTEGER NOT NULL DEFAULT 0,
            quarantined_count INTEGER NOT NULL DEFAULT 0,
            retries INTEGER NOT NULL DEFAULT 0,
            workflow_id TEXT,
            quarantine_key TEXT,
            created_at TEXT NOT NULL,
            finished_at TEXT
          )`,
        )
        .run();
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS partitions (
            partition_key TEXT PRIMARY KEY,
            batch_id TEXT NOT NULL,
            partition_date TEXT NOT NULL,
            tenant TEXT NOT NULL,
            category TEXT NOT NULL,
            row_count INTEGER NOT NULL,
            sum_amount REAL NOT NULL,
            r2_key TEXT NOT NULL
          )`,
        )
        .run();
      await db
        .prepare(
          `CREATE INDEX IF NOT EXISTS idx_partitions_lookup ON partitions(tenant, partition_date, category)`,
        )
        .run();
    })().catch((e) => {
      etlDbReady = null;
      throw e;
    });
  }
  await etlDbReady;
}

export class BatchDedupeDO extends DurableObject<EtlEnv> {
  constructor(ctx: DurableObjectState, env: EtlEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS seen_batches (
          batch_id TEXT PRIMARY KEY,
          workflow_id TEXT NOT NULL,
          accepted_count INTEGER NOT NULL,
          quarantined_count INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS seen_events (
          event_id TEXT PRIMARY KEY,
          batch_id TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS transient_attempts (
          batch_id TEXT PRIMARY KEY,
          attempts INTEGER NOT NULL DEFAULT 0
        );
      `);
    });
  }

  async checkAndFilterBatch(
    batchId: string,
    events: EtlEventRecord[],
    quarantinedCount: number,
  ): Promise<{
    deduped: boolean;
    workflowId: string;
    acceptedEvents: EtlEventRecord[];
  }> {
    const existing = this.ctx.storage.sql
      .exec<{ workflow_id: string }>(
        `SELECT workflow_id FROM seen_batches WHERE batch_id = ?`,
        batchId,
      )
      .toArray();
    if (existing.length > 0) {
      return {
        deduped: true,
        workflowId: existing[0].workflow_id,
        acceptedEvents: [],
      };
    }

    const acceptedEvents: EtlEventRecord[] = [];
    for (const ev of events) {
      const seen = this.ctx.storage.sql
        .exec<{ event_id: string }>(
          `SELECT event_id FROM seen_events WHERE event_id = ?`,
          ev.eventId,
        )
        .toArray();
      if (seen.length === 0) {
        this.ctx.storage.sql.exec(
          `INSERT INTO seen_events (event_id, batch_id) VALUES (?, ?)`,
          ev.eventId,
          batchId,
        );
        acceptedEvents.push(ev);
      }
    }

    const workflowId = `etl-${batchId}`;
    this.ctx.storage.sql.exec(
      `INSERT INTO seen_batches (batch_id, workflow_id, accepted_count, quarantined_count, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      batchId,
      workflowId,
      acceptedEvents.length,
      quarantinedCount,
      new Date().toISOString(),
    );

    return { deduped: false, workflowId, acceptedEvents };
  }

  async consumeTransientAttempt(
    batchId: string,
    maxFailures: number,
  ): Promise<{ shouldFail: boolean; attemptNumber: number }> {
    const rows = this.ctx.storage.sql
      .exec<{ attempts: number }>(
        `SELECT attempts FROM transient_attempts WHERE batch_id = ?`,
        batchId,
      )
      .toArray();
    const next = (rows[0]?.attempts ?? 0) + 1;
    this.ctx.storage.sql.exec(
      `INSERT INTO transient_attempts (batch_id, attempts) VALUES (?, ?)
       ON CONFLICT(batch_id) DO UPDATE SET attempts = excluded.attempts`,
      batchId,
      next,
    );
    return {
      shouldFail: next <= maxFailures,
      attemptNumber: next,
    };
  }
}

export class EtlPipelineWorkflow extends WorkflowEntrypoint<
  EtlEnv,
  EtlWorkflowParams
> {
  async run(
    event: Readonly<WorkflowEvent<EtlWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<{ batchId: string; partitions: number }> {
    const { batchId, stagingKey, simulateTransientFailures } = event.payload;

    const aggregatedJson = await step.do(
      "transform-with-retry",
      {
        retries: { limit: 4, delay: "200 milliseconds", backoff: "linear" },
      },
      async () => {
        if (simulateTransientFailures > 0) {
          const stub = this.env.INGEST_DEDUPE_DO.get(
            this.env.INGEST_DEDUPE_DO.idFromName("global-dedupe"),
          );
          const check = await stub.consumeTransientAttempt(
            batchId,
            simulateTransientFailures,
          );
          await ensureEtlSchema(this.env.CATALOG_DB);
          await this.env.CATALOG_DB.prepare(
            `UPDATE batches SET retries = ? WHERE batch_id = ?`,
          )
            .bind(Math.max(0, check.attemptNumber - 1), batchId)
            .run();
          if (check.shouldFail) {
            throw new Error(
              `Simulated transient ETL failure attempt ${check.attemptNumber}/${simulateTransientFailures}`,
            );
          }
        }

        const obj = await this.env.LAKE_R2.get(stagingKey);
        if (!obj) {
          return JSON.stringify([]);
        }
        const text = await obj.text();
        const buckets = new Map<
          string,
          {
            partitionDate: string;
            tenant: string;
            category: string;
            rows: EtlEventRecord[];
            sumAmount: number;
          }
        >();

        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line) as EtlEventRecord;
          const date = ev.ts.slice(0, 10);
          const key = `${date}|${ev.tenant}|${ev.category}`;
          let bucket = buckets.get(key);
          if (!bucket) {
            bucket = {
              partitionDate: date,
              tenant: ev.tenant,
              category: ev.category,
              rows: [],
              sumAmount: 0,
            };
            buckets.set(key, bucket);
          }
          bucket.rows.push(ev);
          bucket.sumAmount += ev.amount;
        }

        return JSON.stringify([...buckets.values()]);
      },
    );

    const partitions = JSON.parse(aggregatedJson) as Array<{
      partitionDate: string;
      tenant: string;
      category: string;
      rows: EtlEventRecord[];
      sumAmount: number;
    }>;

    await step.do("write-partitions-and-catalog", async () => {
      await ensureEtlSchema(this.env.CATALOG_DB);
      const stmts: D1PreparedStatement[] = [];
      for (const p of partitions) {
        const r2Key = `partitions/date=${p.partitionDate}/tenant=${p.tenant}/category=${p.category}/batch=${batchId}.json`;
        await this.env.LAKE_R2.put(
          r2Key,
          JSON.stringify({
            batchId,
            partitionDate: p.partitionDate,
            tenant: p.tenant,
            category: p.category,
            rowCount: p.rows.length,
            sumAmount: p.sumAmount,
            rows: p.rows,
          }),
          { httpMetadata: { contentType: "application/json" } },
        );

        stmts.push(
          this.env.CATALOG_DB.prepare(
            `INSERT OR REPLACE INTO partitions (
              partition_key, batch_id, partition_date, tenant, category,
              row_count, sum_amount, r2_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).bind(
            r2Key,
            batchId,
            p.partitionDate,
            p.tenant,
            p.category,
            p.rows.length,
            p.sumAmount,
            r2Key,
          ),
        );
      }
      stmts.push(
        this.env.CATALOG_DB.prepare(
          `UPDATE batches SET status = 'completed', finished_at = ? WHERE batch_id = ?`,
        ).bind(new Date().toISOString(), batchId),
      );
      await this.env.CATALOG_DB.batch(stmts);
    });

    return { batchId, partitions: partitions.length };
  }
}
