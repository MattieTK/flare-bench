import {
  BatchDedupeDO,
  EtlPipelineWorkflow,
  ensureEtlSchema,
  type EtlEnv,
  type EtlEventRecord,
} from "./etl.ts";

export { BatchDedupeDO, EtlPipelineWorkflow };

function isValidEvent(obj: unknown): obj is EtlEventRecord {
  if (!obj || typeof obj !== "object") return false;
  const r = obj as Record<string, unknown>;
  return (
    typeof r.eventId === "string" &&
    r.eventId.length > 0 &&
    typeof r.tenant === "string" &&
    r.tenant.length > 0 &&
    typeof r.ts === "string" &&
    /^\d{4}-\d{2}-\d{2}/.test(r.ts) &&
    typeof r.category === "string" &&
    r.category.length > 0 &&
    typeof r.amount === "number" &&
    Number.isFinite(r.amount)
  );
}

/**
 * Incremental TransformStream parser for streaming NDJSON ingestion.
 */
function createNdjsonValidationStream(): TransformStream<
  Uint8Array,
  { valid: boolean; raw: string; parsed?: EtlEventRecord }
> {
  const decoder = new TextDecoder();
  let remainder = "";

  return new TransformStream({
    transform(chunk, controller) {
      remainder += decoder.decode(chunk, { stream: true });
      const lines = remainder.split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (isValidEvent(parsed)) {
            controller.enqueue({ valid: true, raw: trimmed, parsed });
          } else {
            controller.enqueue({ valid: false, raw: trimmed });
          }
        } catch {
          controller.enqueue({ valid: false, raw: trimmed });
        }
      }
    },
    flush(controller) {
      const last = remainder.trim();
      if (!last) return;
      try {
        const parsed = JSON.parse(last) as unknown;
        if (isValidEvent(parsed)) {
          controller.enqueue({ valid: true, raw: last, parsed });
        } else {
          controller.enqueue({ valid: false, raw: last });
        }
      } catch {
        controller.enqueue({ valid: false, raw: last });
      }
    },
  });
}

export default {
  async fetch(request: Request, env: EtlEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/_health") {
      return Response.json({ ok: true });
    }

    if (url.pathname === "/v1/ingest" && request.method === "POST") {
      const batchId =
        url.searchParams.get("batchId") || `batch-${crypto.randomUUID()}`;
      const simulateTransientFailures = Number(
        url.searchParams.get("simulateTransientFailures") ?? "0",
      );

      if (!request.body) {
        return Response.json({ error: "Empty body" }, { status: 400 });
      }

      const validEvents: EtlEventRecord[] = [];
      const poisonLines: string[] = [];

      const recordStream = request.body.pipeThrough(createNdjsonValidationStream());
      const reader = recordStream.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value.valid && value.parsed) {
            validEvents.push(value.parsed);
          } else {
            poisonLines.push(value.raw);
          }
        }
      } finally {
        reader.releaseLock();
      }

      const stub = env.INGEST_DEDUPE_DO.get(
        env.INGEST_DEDUPE_DO.idFromName("global-dedupe"),
      );
      const dedupeRes = await stub.checkAndFilterBatch(
        batchId,
        validEvents,
        poisonLines.length,
      );

      if (dedupeRes.deduped) {
        return Response.json(
          {
            batchId,
            acceptedCount: 0,
            quarantinedCount: poisonLines.length,
            deduped: true,
            workflowId: dedupeRes.workflowId,
          },
          { status: 202 },
        );
      }

      await ensureEtlSchema(env.CATALOG_DB);

      let quarantineKey: string | null = null;
      if (poisonLines.length > 0) {
        quarantineKey = `quarantine/${batchId}.ndjson`;
        await env.LAKE_R2.put(quarantineKey, poisonLines.join("\n") + "\n", {
          httpMetadata: { contentType: "application/x-ndjson" },
        });
      }

      const stagingKey = `staging/${batchId}.ndjson`;
      const stagingPayload = dedupeRes.acceptedEvents
        .map((e) => JSON.stringify(e))
        .join("\n");
      await env.LAKE_R2.put(stagingKey, stagingPayload);

      await env.CATALOG_DB.prepare(
        `INSERT OR REPLACE INTO batches (
          batch_id, status, accepted_count, quarantined_count, retries,
          workflow_id, quarantine_key, created_at
        ) VALUES (?, 'running', ?, ?, 0, ?, ?, ?)`,
      )
        .bind(
          batchId,
          dedupeRes.acceptedEvents.length,
          poisonLines.length,
          dedupeRes.workflowId,
          quarantineKey,
          new Date().toISOString(),
        )
        .run();

      await env.ETL_WORKFLOW.create({
        id: dedupeRes.workflowId,
        params: {
          batchId,
          stagingKey,
          simulateTransientFailures,
        },
      });
      await env.ETL_QUEUE.send({ batchId, stagingKey });

      return Response.json(
        {
          batchId,
          acceptedCount: dedupeRes.acceptedEvents.length,
          quarantinedCount: poisonLines.length,
          quarantineKey,
          deduped: false,
          workflowId: dedupeRes.workflowId,
        },
        { status: 202 },
      );
    }

    const batchMatch = url.pathname.match(/^\/v1\/batches\/([^/]+)$/);
    if (batchMatch && request.method === "GET") {
      const batchId = decodeURIComponent(batchMatch[1]);
      await ensureEtlSchema(env.CATALOG_DB);
      const row = await env.CATALOG_DB.prepare(
        `SELECT * FROM batches WHERE batch_id = ?`,
      )
        .bind(batchId)
        .first<Record<string, unknown>>();
      if (!row) return Response.json({ error: "Not found" }, { status: 404 });

      let workflowStatus: unknown = null;
      if (row.workflow_id) {
        try {
          const inst = await env.ETL_WORKFLOW.get(String(row.workflow_id));
          workflowStatus = await inst.status();
        } catch {
          workflowStatus = null;
        }
      }

      return Response.json({
        batchId: row.batch_id,
        status: row.status,
        acceptedCount: Number(row.accepted_count ?? 0),
        quarantinedCount: Number(row.quarantined_count ?? 0),
        retries: Number(row.retries ?? 0),
        quarantineKey: row.quarantine_key,
        workflowStatus,
      });
    }

    if (url.pathname === "/v1/query" && request.method === "GET") {
      const tenant = url.searchParams.get("tenant");
      const from = url.searchParams.get("from") ?? "0000-01-01";
      const to = url.searchParams.get("to") ?? "9999-12-31";
      const category = url.searchParams.get("category");

      await ensureEtlSchema(env.CATALOG_DB);
      const totalRow = await env.CATALOG_DB.prepare(
        `SELECT COUNT(*) as c FROM partitions`,
      ).first<{ c: number }>();

      const conditions: string[] = [
        `partition_date >= ?`,
        `partition_date <= ?`,
      ];
      const binds: Array<string> = [from.slice(0, 10), to.slice(0, 10)];
      if (tenant) {
        conditions.push(`tenant = ?`);
        binds.push(tenant);
      }
      if (category) {
        conditions.push(`category = ?`);
        binds.push(category);
      }

      const { results } = await env.CATALOG_DB.prepare(
        `SELECT r2_key, category, row_count, sum_amount
         FROM partitions
         WHERE ${conditions.join(" AND ")}`,
      )
        .bind(...binds)
        .all<{
          r2_key: string;
          category: string;
          row_count: number;
          sum_amount: number;
        }>();

      const matched = results ?? [];
      let totalAmount = 0;
      let count = 0;
      const breakdown: Record<string, { count: number; amount: number }> = {};

      // Read pruned partition objects from R2 to verify exact stored rows
      const objects = await Promise.all(
        matched.map(async (p) => {
          const obj = await env.LAKE_R2.get(p.r2_key);
          if (!obj) return null;
          return (await obj.json()) as {
            category: string;
            rowCount: number;
            sumAmount: number;
          };
        }),
      );

      for (const obj of objects) {
        if (!obj) continue;
        totalAmount += obj.sumAmount;
        count += obj.rowCount;
        const cur = breakdown[obj.category] ?? { count: 0, amount: 0 };
        cur.count += obj.rowCount;
        cur.amount += obj.sumAmount;
        breakdown[obj.category] = cur;
      }

      return Response.json({
        totalAmount: Math.round(totalAmount * 100) / 100,
        count,
        partitionsScanned: matched.length,
        totalPartitions: Number(totalRow?.c ?? 0),
        breakdown,
      });
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },

  async queue(batch: MessageBatch, _env: EtlEnv): Promise<void> {
    batch.ackAll();
  },
} satisfies ExportedHandler<EtlEnv>;
