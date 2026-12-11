import { join } from "node:path";
import type { CheckResult } from "@flare-bench/core";
import { computeLatencyHistogram } from "../../metrics.ts";
import type { GraderContext, GraderResult, TaskGraderModule } from "../../types.ts";

const TASK_ID = "durable-etl-pipeline";

async function waitForBatchComplete(
  baseUrl: string,
  batchId: string,
  timeoutMs = 15_000,
): Promise<{
  status: string;
  acceptedCount: number;
  quarantinedCount: number;
  retries: number;
}> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/v1/batches/${encodeURIComponent(batchId)}`);
    if (res.ok) {
      const json = (await res.json()) as {
        status: string;
        acceptedCount: number;
        quarantinedCount: number;
        retries: number;
      };
      if (json.status === "completed" || json.status === "failed") {
        return json;
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for batch ${batchId} completion`);
}

export const durableEtlPipelineTask: TaskGraderModule = {
  taskId: TASK_ID,
  starterDir: join(import.meta.dirname, "starter"),
  referenceDir: join(import.meta.dirname, "reference"),

  async grade(ctx: GraderContext): Promise<GraderResult> {
    const checks: CheckResult[] = [];
    const { baseUrl } = ctx;
    const prefix = Date.now();

    // 1. Streaming NDJSON ingest with valid + poison-pill lines across multiple tenants/dates
    const tIngest = Date.now();
    const batch1 = `b1-${prefix}`;
    const ndjson1 = [
      JSON.stringify({ eventId: `${batch1}-1`, tenant: "acme", ts: "2026-12-01T10:00:00Z", category: "compute", amount: 12.5 }),
      "{broken-json-line",
      JSON.stringify({ eventId: `${batch1}-2`, tenant: "acme", ts: "2026-12-01T11:00:00Z", category: "storage", amount: 7.5 }),
      JSON.stringify({ eventId: `${batch1}-bad`, tenant: "", ts: "invalid", amount: "NaN" }),
      JSON.stringify({ eventId: `${batch1}-3`, tenant: "globex", ts: "2026-12-02T09:00:00Z", category: "compute", amount: 100 }),
    ].join("\n");

    // Metered phase: one batch through the whole pipeline, to completion.
    const endIngest = ctx.meter.begin("ingest");
    const ing1Res = await fetch(`${baseUrl}/v1/ingest?batchId=${batch1}`, {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: ndjson1,
    });
    const ing1Json = (await ing1Res.json().catch(() => ({}))) as {
      acceptedCount?: number;
      quarantinedCount?: number;
      deduped?: boolean;
    };
    const b1State = await waitForBatchComplete(baseUrl, batch1);
    endIngest(1);

    checks.push({
      id: "func-stream-quarantine",
      name: "Streaming NDJSON ingest accepts 3 valid records and quarantines 2 poison pills",
      category: "functional",
      passed:
        ing1Res.status === 202 &&
        ing1Json.acceptedCount === 3 &&
        ing1Json.quarantinedCount === 2 &&
        b1State.status === "completed",
      weight: 3,
      durationMs: Date.now() - tIngest,
      detail: `ingest=${JSON.stringify(ing1Json)} state=${JSON.stringify(b1State)}`,
    });

    // 2. Duplicate batch resubmission must be idempotent
    const tDedupe = Date.now();
    const dupRes = await fetch(`${baseUrl}/v1/ingest?batchId=${batch1}`, {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: ndjson1,
    });
    const dupJson = (await dupRes.json().catch(() => ({}))) as {
      deduped?: boolean;
      acceptedCount?: number;
    };
    checks.push({
      id: "conc-batch-dedupe",
      name: "Duplicate batch resubmission deduplicates cleanly with zero double count",
      category: "concurrency",
      passed: dupRes.status === 202 && dupJson.deduped === true,
      weight: 2,
      durationMs: Date.now() - tDedupe,
      detail: JSON.stringify(dupJson),
    });

    // 3. Transient failure simulation + Workflow automatic retry recovery
    const tFault = Date.now();
    const batchFault = `bf-${prefix}`;
    const ndjsonFault = [
      JSON.stringify({ eventId: `${batchFault}-1`, tenant: "acme", ts: "2026-12-03T10:00:00Z", category: "ai", amount: 50 }),
    ].join("\n");
    const faultIng = await fetch(
      `${baseUrl}/v1/ingest?batchId=${batchFault}&simulateTransientFailures=2`,
      {
        method: "POST",
        headers: { "content-type": "application/x-ndjson" },
        body: ndjsonFault,
      },
    );
    const faultState = await waitForBatchComplete(baseUrl, batchFault, 20_000);
    checks.push({
      id: "fault-workflow-retry",
      name: "Workflow automatically retries 2 simulated failures and completes ETL",
      category: "fault",
      passed:
        faultIng.status === 202 &&
        faultState.status === "completed" &&
        faultState.retries >= 2,
      weight: 3,
      durationMs: Date.now() - tFault,
      detail: JSON.stringify(faultState),
    });

    // 4. Partition-pruned analytical query accuracy
    const tQuery = Date.now();
    const qRes = await fetch(
      `${baseUrl}/v1/query?tenant=acme&from=2026-12-01&to=2026-12-01`,
    );
    const qJson = (await qRes.json().catch(() => ({}))) as {
      totalAmount?: number;
      count?: number;
      partitionsScanned?: number;
      totalPartitions?: number;
    };
    checks.push({
      id: "func-partition-pruning",
      name: "Partition-pruned query returns exact acme sum (20) scanning fewer than total partitions",
      category: "functional",
      passed:
        qRes.ok &&
        qJson.totalAmount === 20 &&
        qJson.count === 2 &&
        (qJson.partitionsScanned ?? 0) > 0 &&
        (qJson.partitionsScanned ?? 99) < (qJson.totalPartitions ?? 0),
      weight: 3,
      durationMs: Date.now() - tQuery,
      detail: JSON.stringify(qJson),
    });

    // 5. Concurrent query + ingest benchmark
    const samples: number[] = [];
    let errors = 0;
    const totalOps = 80;
    const endQuery = ctx.meter.begin("query");
    const tLoad = performance.now();
    await Promise.all(
      Array.from({ length: totalOps }, async (_, i) => {
        const t0 = performance.now();
        try {
          const r = await fetch(
            `${baseUrl}/v1/query?tenant=${i % 2 === 0 ? "acme" : "globex"}`,
          );
          await r.arrayBuffer();
          if (r.ok) samples.push(performance.now() - t0);
          else errors += 1;
        } catch {
          errors += 1;
        }
      }),
    );
    const latency = computeLatencyHistogram(
      samples,
      errors,
      performance.now() - tLoad,
    );
    endQuery(totalOps);

    return {
      checks,
      latency,
      workloadOps: totalOps,
      estimatedDoRequests: 4,
      estimatedQueueMessages: 2,
      estimatedWorkflowSteps: 6,
      estimatedR2ClassAOps: 7,
      estimatedR2ClassBOps: totalOps * 2,
      estimatedD1Queries: totalOps + 6,
      estimatedD1RowsRead: totalOps * 3,
      estimatedD1RowsWritten: 8,
    };
  },
};

export default durableEtlPipelineTask;
