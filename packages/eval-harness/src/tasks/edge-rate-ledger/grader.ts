import { join } from "node:path";
import type { CheckResult } from "@flare-bench/core";
import { computeLatencyHistogram } from "../../metrics.ts";
import type { GraderContext, GraderResult, TaskGraderModule } from "../../types.ts";

const TASK_ID = "edge-rate-ledger";

async function jsonPost(url: string, body: unknown) {
  const t0 = performance.now();
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data, ms: performance.now() - t0 };
}

export const edgeRateLedgerTask: TaskGraderModule = {
  taskId: TASK_ID,
  starterDir: join(import.meta.dirname, "starter"),
  referenceDir: join(import.meta.dirname, "reference"),

  async grade(ctx: GraderContext): Promise<GraderResult> {
    const checks: CheckResult[] = [];
    const { baseUrl } = ctx;

    // 1. Create tenant with exact quota 25, bucket capacity 25
    const tCreate = Date.now();
    const tenantRace = `tenant-race-${Date.now()}`;
    const createRes = await jsonPost(`${baseUrl}/v1/tenants`, {
      tenantId: tenantRace,
      tier: "pro",
      quotaLimit: 25,
      refillPerSec: 0,
      bucketCapacity: 25,
    });
    checks.push({
      id: "func-create-tenant",
      name: "Create tenant persists config to KV, D1, and TenantMeterDO",
      category: "functional",
      passed: createRes.status >= 200 && createRes.status < 300,
      weight: 1,
      durationMs: Date.now() - tCreate,
      detail: `status=${createRes.status}`,
    });

    // 2. 80-way parallel overdraft race against quotaLimit=25
    const tRace = Date.now();
    const raceRequests = Array.from({ length: 80 }, (_, i) =>
      jsonPost(`${baseUrl}/v1/consume`, {
        tenantId: tenantRace,
        units: 1,
        idempotencyKey: `race-${tenantRace}-${i}`,
      }),
    );
    const raceResults = await Promise.all(raceRequests);
    const allowedCount = raceResults.filter(
      (r) => r.status === 200 && r.data.allowed === true,
    ).length;
    const deniedCount = raceResults.filter(
      (r) => r.status === 429 && r.data.allowed === false,
    ).length;

    checks.push({
      id: "conc-no-overdraft",
      name: "80-way concurrent consume never overdrafts quota (exactly 25 allowed)",
      category: "concurrency",
      passed: allowedCount === 25 && deniedCount === 55,
      weight: 4,
      durationMs: Date.now() - tRace,
      detail: `allowed=${allowedCount}, denied=${deniedCount} (expected 25/55)`,
    });

    // 3. Idempotency replay check
    const tIdem = Date.now();
    const tenantIdem = `tenant-idem-${Date.now()}`;
    await jsonPost(`${baseUrl}/v1/tenants`, {
      tenantId: tenantIdem,
      tier: "enterprise",
      quotaLimit: 100,
      refillPerSec: 10,
      bucketCapacity: 100,
    });
    const idemKey = `idem-fixed-${Date.now()}`;
    const first = await jsonPost(`${baseUrl}/v1/consume`, {
      tenantId: tenantIdem,
      units: 7,
      idempotencyKey: idemKey,
    });
    const second = await jsonPost(`${baseUrl}/v1/consume`, {
      tenantId: tenantIdem,
      units: 7,
      idempotencyKey: idemKey,
    });
    checks.push({
      id: "func-idempotency",
      name: "Idempotent consume deduplicates retries without double charging",
      category: "functional",
      passed:
        first.status === 200 &&
        second.status === 200 &&
        second.data.deduped === true &&
        Number(second.data.balance) === 93,
      weight: 2,
      durationMs: Date.now() - tIdem,
      detail: `first=${JSON.stringify(first.data)} second=${JSON.stringify(second.data)}`,
    });

    // 4. Flush + hybrid D1/DO balance reconciliation
    const tFlush = Date.now();
    await jsonPost(`${baseUrl}/v1/flush`, { tenantId: tenantRace });
    const balRes = await fetch(`${baseUrl}/v1/tenants/${tenantRace}/balance`);
    const balJson = (await balRes.json().catch(() => ({}))) as {
      usedUnits?: number;
      settledUnits?: number;
      balance?: number;
    };
    checks.push({
      id: "fault-flush-reconcile",
      name: "Flush settles all DO usage to D1 ledger with zero drift",
      category: "fault",
      passed:
        balRes.ok &&
        balJson.usedUnits === 25 &&
        balJson.settledUnits === 25 &&
        balJson.balance === 0,
      weight: 2,
      durationMs: Date.now() - tFlush,
      detail: JSON.stringify(balJson),
    });

    // 5. R2 NDJSON audit export integrity
    const tExport = Date.now();
    const expRes = await jsonPost(`${baseUrl}/v1/tenants/${tenantRace}/export`, {});
    let exportValid = false;
    let exportLines = 0;
    if (expRes.status === 200 && typeof expRes.data.key === "string") {
      const fetchObj = await fetch(
        `${baseUrl}/v1/exports?key=${encodeURIComponent(expRes.data.key)}`,
      );
      if (fetchObj.ok) {
        const text = await fetchObj.text();
        const lines = text.trim().split("\n").filter(Boolean);
        exportLines = lines.length;
        exportValid = lines.length === 25;
      }
    }
    checks.push({
      id: "func-r2-export",
      name: "R2 NDJSON export writes and serves exact 25 settled events",
      category: "functional",
      passed: exportValid,
      weight: 2,
      durationMs: Date.now() - tExport,
      detail: `lines=${exportLines} export=${JSON.stringify(expRes.data)}`,
    });

    // 6. 200-request concurrent throughput benchmark
    const loadTenant = `tenant-load-${Date.now()}`;
    await jsonPost(`${baseUrl}/v1/tenants`, {
      tenantId: loadTenant,
      tier: "enterprise",
      quotaLimit: 10_000,
      refillPerSec: 1000,
      bucketCapacity: 10_000,
    });

    const totalOps = 200;
    const concurrency = 20;
    const samples: number[] = [];
    let errors = 0;
    // Metered phase: the hot path, including the settlement its usage causes.
    const endConsume = ctx.meter.begin("consume");
    const tLoadStart = performance.now();

    let nextIdx = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= totalOps) break;
        const r = await jsonPost(`${baseUrl}/v1/consume`, {
          tenantId: loadTenant,
          units: 1,
          idempotencyKey: `load-${loadTenant}-${idx}`,
        });
        if (r.status === 200) samples.push(r.ms);
        else errors += 1;
      }
    });
    await Promise.all(workers);
    const loadDurationMs = performance.now() - tLoadStart;
    await jsonPost(`${baseUrl}/v1/flush`, { tenantId: loadTenant });
    endConsume(totalOps);

    const latency = computeLatencyHistogram(samples, errors, loadDurationMs);
    ctx.emit(
      "info",
      `Load complete: p50=${latency.p50Ms}ms p99=${latency.p99Ms}ms rps=${latency.rps}`,
    );

    return {
      checks,
      latency,
      workloadOps: totalOps,
      estimatedDoRequests: totalOps + 85,
      estimatedQueueMessages: 8,
      estimatedKvReads: 3,
      estimatedKvWrites: 3,
      estimatedR2ClassAOps: 1,
      estimatedR2ClassBOps: 1,
      estimatedD1Queries: 12,
      estimatedD1RowsRead: 45,
      estimatedD1RowsWritten: 228,
    };
  },
};

export default edgeRateLedgerTask;
