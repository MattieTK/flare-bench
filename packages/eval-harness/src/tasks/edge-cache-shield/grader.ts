import { createServer } from "node:http";
import { join } from "node:path";
import type { CheckResult } from "@flare-bench/core";
import { computeLatencyHistogram } from "../../metrics.ts";
import type { GraderContext, GraderResult, TaskGraderModule } from "../../types.ts";

const TASK_ID = "edge-cache-shield";

export const edgeCacheShieldTask: TaskGraderModule = {
  taskId: TASK_ID,
  starterDir: join(import.meta.dirname, "starter"),
  referenceDir: join(import.meta.dirname, "reference"),

  async grade(ctx: GraderContext): Promise<GraderResult> {
    const checks: CheckResult[] = [];
    const binaryAsset = new Uint8Array(128 * 1024);
    for (let i = 0; i < binaryAsset.length; i++) {
      binaryAsset[i] = (i * 17 + 3) & 0xff;
    }

    let originHits = 0;
    let outageMode = false;
    let versionCounter = 1;

    const originServer = createServer(async (req, res) => {
      originHits += 1;
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

      if (outageMode) {
        res.writeHead(503, { "Content-Type": "text/plain" });
        res.end("Origin temporarily unavailable");
        return;
      }

      if (reqUrl.pathname === "/asset.bin") {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "public, max-age=120",
          ETag: '"asset-v1"',
        });
        res.end(Buffer.from(binaryAsset));
        return;
      }

      // Artificial latency so concurrent cold misses overlap cleanly
      await new Promise((r) => setTimeout(r, 80));
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=1, stale-while-revalidate=60",
        "Surrogate-Key": "product:42 catalog",
        ETag: `"v${versionCounter}"`,
      });
      res.end(
        JSON.stringify({
          item: 42,
          version: versionCounter,
          hitsAtOrigin: originHits,
        }),
      );
    });

    await new Promise<void>((resolve) =>
      originServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = originServer.address();
    const originPort = typeof addr === "object" && addr ? addr.port : 0;
    const originBase = `http://127.0.0.1:${originPort}`;
    const originId = `mock-${Date.now()}`;

    try {
      await fetch(`${ctx.baseUrl}/admin/origins`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ originId, baseUrl: originBase }),
      });

      // 1. 50-way singleflight thundering herd on cold miss
      const tHerd = Date.now();
      const hitsBeforeHerd = originHits;
      const herdResponses = await Promise.all(
        Array.from({ length: 50 }, async () => {
          const r = await fetch(`${ctx.baseUrl}/cdn/${originId}/items/42`);
          const text = await r.text();
          return {
            status: r.status,
            cacheStatus: r.headers.get("x-cache-status"),
            text,
          };
        }),
      );
      const herdOriginDelta = originHits - hitsBeforeHerd;
      const all200 = herdResponses.every((r) => r.status === 200);
      checks.push({
        id: "conc-singleflight",
        name: "50-way concurrent cold miss collapses into 1 origin fetch",
        category: "concurrency",
        passed: all200 && herdOriginDelta === 1,
        weight: 4,
        durationMs: Date.now() - tHerd,
        detail: `originHitsDelta=${herdOriginDelta} (expected 1)`,
      });

      // 2. Surrogate-key tag purge
      const tPurge = Date.now();
      versionCounter = 2;
      const purgeRes = await fetch(`${ctx.baseUrl}/admin/purge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tags: ["product:42"], originId }),
      });
      const afterPurgeRes = await fetch(`${ctx.baseUrl}/cdn/${originId}/items/42`);
      const afterPurgeJson = (await afterPurgeRes.json().catch(() => ({}))) as {
        version?: number;
      };
      checks.push({
        id: "func-tag-purge",
        name: "Surrogate-Key tag purge immediately invalidates L1+L2+R2 cache",
        category: "functional",
        passed: purgeRes.ok && afterPurgeRes.ok && afterPurgeJson.version === 2,
        weight: 2,
        durationMs: Date.now() - tPurge,
        detail: `version=${afterPurgeJson.version}`,
      });

      // 3. HTTP Range 206 Partial Content served from R2 Cache Reserve
      const tRange = Date.now();
      await fetch(`${ctx.baseUrl}/cdn/${originId}/asset.bin`);
      const hitsBeforeRange = originHits;
      const rangeRes = await fetch(`${ctx.baseUrl}/cdn/${originId}/asset.bin`, {
        headers: { Range: "bytes=1024-4095" },
      });
      const rangeBytes = new Uint8Array(await rangeRes.arrayBuffer());
      const expectedSlice = binaryAsset.slice(1024, 4096);
      const bytesMatch =
        rangeBytes.byteLength === expectedSlice.byteLength &&
        rangeBytes.every((b, i) => b === expectedSlice[i]);

      checks.push({
        id: "func-r2-range-206",
        name: "HTTP Range 206 serves exact 3072-byte slice from R2 without origin hit",
        category: "functional",
        passed:
          rangeRes.status === 206 &&
          bytesMatch &&
          originHits === hitsBeforeRange,
        weight: 2,
        durationMs: Date.now() - tRange,
        detail: `status=${rangeRes.status} bytes=${rangeBytes.byteLength} range=${rangeRes.headers.get("content-range")} originDelta=${originHits - hitsBeforeRange}`,
      });

      // 4. Origin 503 circuit breaker stale-if-error fallback
      const tOutage = Date.now();
      await new Promise((r) => setTimeout(r, 1150)); // expire max-age=1s
      outageMode = true;
      const staleRes = await fetch(`${ctx.baseUrl}/cdn/${originId}/items/42`);
      const staleStatus = staleRes.headers.get("x-cache-status");
      const staleBody = (await staleRes.json().catch(() => ({}))) as {
        item?: number;
      };
      checks.push({
        id: "fault-stale-circuit-breaker",
        name: "503 origin outage triggers circuit breaker and serves stale copy from R2",
        category: "fault",
        passed:
          staleRes.status === 200 &&
          staleStatus === "STALE" &&
          staleBody.item === 42,
        weight: 3,
        durationMs: Date.now() - tOutage,
        detail: `status=${staleRes.status} x-cache=${staleStatus} warning=${staleRes.headers.get("warning")}`,
      });

      // 5. 250-request L1 Cache API hit load test
      outageMode = false;
      await fetch(`${ctx.baseUrl}/cdn/${originId}/asset.bin`); // ensure warm in L1
      const hitsBeforeLoad = originHits;
      const samples: number[] = [];
      let errors = 0;
      const totalOps = 250;
      const endRead = ctx.meter.begin("cached-read");
      const tLoad = performance.now();
      let nextIdx = 0;
      await Promise.all(
        Array.from({ length: 25 }, async () => {
          while (true) {
            const idx = nextIdx++;
            if (idx >= totalOps) break;
            const t0 = performance.now();
            const r = await fetch(`${ctx.baseUrl}/cdn/${originId}/asset.bin`);
            await r.arrayBuffer();
            if (r.ok) samples.push(performance.now() - t0);
            else errors += 1;
          }
        }),
      );
      const latency = computeLatencyHistogram(
        samples,
        errors,
        performance.now() - tLoad,
      );
      endRead(totalOps);
      const loadOriginHits = originHits - hitsBeforeLoad;

      return {
        checks,
        latency,
        workloadOps: totalOps,
        originHits: loadOriginHits,
        estimatedDoRequests: 8,
        estimatedKvReads: totalOps,
        estimatedKvWrites: 4,
        estimatedR2ClassAOps: 3,
        estimatedR2ClassBOps: 5,
      };
    } finally {
      originServer.close();
    }
  },
};

export default edgeCacheShieldTask;
