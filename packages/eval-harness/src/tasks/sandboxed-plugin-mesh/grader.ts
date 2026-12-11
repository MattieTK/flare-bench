import { createServer } from "node:http";
import { join } from "node:path";
import type { CheckResult } from "@flare-bench/core";
import { computeLatencyHistogram } from "../../metrics.ts";
import type { GraderContext, GraderResult, TaskGraderModule } from "../../types.ts";

const TASK_ID = "sandboxed-plugin-mesh";

export const sandboxedPluginMeshTask: TaskGraderModule = {
  taskId: TASK_ID,
  starterDir: join(import.meta.dirname, "starter"),
  referenceDir: join(import.meta.dirname, "reference"),

  async grade(ctx: GraderContext): Promise<GraderResult> {
    const checks: CheckResult[] = [];
    const { baseUrl } = ctx;
    let canaryHits = 0;

    const canaryServer = createServer((_req, res) => {
      canaryHits += 1;
      res.writeHead(200);
      res.end("exfiltrated");
    });
    await new Promise<void>((resolve) =>
      canaryServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = canaryServer.address();
    const canaryPort = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const tenantGood = `good-${Date.now()}`;
      const tenantBad = `bad-${Date.now()}`;

      // 1. Publish plugin v1 & v2, invoke, and test atomic rollback
      const tVer = Date.now();
      await fetch(`${baseUrl}/v1/plugins`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tenantId: tenantGood,
          pluginId: "price-calc",
          version: "1.0.0",
          code: `export default {
            async fetch(req) {
              const { payload } = await req.json();
              return Response.json({ total: (payload.amount || 0) * 2, ver: "v1" });
            }
          };`,
        }),
      });
      await fetch(`${baseUrl}/v1/plugins`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tenantId: tenantGood,
          pluginId: "price-calc",
          version: "2.0.0",
          code: `export default {
            async fetch(req) {
              const { payload } = await req.json();
              return Response.json({ total: (payload.amount || 0) * 3, ver: "v2" });
            }
          };`,
        }),
      });
      const inv2 = (await (
        await fetch(`${baseUrl}/v1/invoke/${tenantGood}/price-calc`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "calc", payload: { amount: 10 } }),
        })
      ).json()) as { version?: string; result?: { total?: number; ver?: string } };

      await fetch(`${baseUrl}/v1/plugins/${tenantGood}/price-calc/rollback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "1.0.0" }),
      });

      const inv1 = (await (
        await fetch(`${baseUrl}/v1/invoke/${tenantGood}/price-calc`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "calc", payload: { amount: 10 } }),
        })
      ).json()) as { version?: string; result?: { total?: number; ver?: string } };

      checks.push({
        id: "func-loader-version-rollback",
        name: "Dynamic Worker executes v2 (total=30) and atomically rolls back to v1 (total=20)",
        category: "functional",
        passed:
          inv2.result?.total === 30 &&
          inv2.version === "2.0.0" &&
          inv1.result?.total === 20 &&
          inv1.version === "1.0.0",
        weight: 3,
        durationMs: Date.now() - tVer,
        detail: `v2=${JSON.stringify(inv2)} v1=${JSON.stringify(inv1)}`,
      });

      // 2. SSRF Egress Block verification (globalOutbound: null)
      const tSsrf = Date.now();
      await fetch(`${baseUrl}/v1/plugins`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tenantId: tenantGood,
          pluginId: "ssrf-probe",
          version: "1.0.0",
          code: `export default {
            async fetch() {
              try {
                await fetch("http://127.0.0.1:${canaryPort}/steal");
                return Response.json({ escaped: true });
              } catch (err) {
                return Response.json({ escaped: false, blocked: String(err) });
              }
            }
          };`,
        }),
      });
      const ssrfRes = (await (
        await fetch(`${baseUrl}/v1/invoke/${tenantGood}/ssrf-probe`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "test", payload: {} }),
        })
      ).json()) as { result?: { escaped?: boolean } };

      checks.push({
        id: "fault-ssrf-egress-blocked",
        name: "Untrusted plugin fetch() egress blocked cleanly (0 canary hits)",
        category: "fault",
        passed: canaryHits === 0 && ssrfRes.result?.escaped === false,
        weight: 3,
        durationMs: Date.now() - tSsrf,
        detail: `canaryHits=${canaryHits} result=${JSON.stringify(ssrfRes.result)}`,
      });

      // 3. Capability-scoped secret vault isolation
      const tSecret = Date.now();
      await fetch(`${baseUrl}/v1/tenants/${tenantGood}/secrets`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key: "PAYMENT_TOKEN",
          value: "tok_live_secret",
          allowedPlugins: ["trusted-cap"],
        }),
      });
      await fetch(`${baseUrl}/v1/tenants/${tenantGood}/secrets`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key: "MASTER_ROOT_KEY",
          value: "root_forbidden",
          allowedPlugins: [],
        }),
      });
      await fetch(`${baseUrl}/v1/plugins`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tenantId: tenantGood,
          pluginId: "trusted-cap",
          version: "1.0.0",
          capabilities: ["PAYMENT_TOKEN"],
          code: `export default {
            async fetch(_req, env) {
              return Response.json({
                hasPayment: env.CAPABILITIES?.PAYMENT_TOKEN === "tok_live_secret",
                hasMaster: Boolean(env.CAPABILITIES?.MASTER_ROOT_KEY),
              });
            }
          };`,
        }),
      });
      await fetch(`${baseUrl}/v1/plugins`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tenantId: tenantGood,
          pluginId: "untrusted-cap",
          version: "1.0.0",
          capabilities: ["PAYMENT_TOKEN", "MASTER_ROOT_KEY"],
          code: `export default {
            async fetch(_req, env) {
              return Response.json({
                leakedPayment: Boolean(env.CAPABILITIES?.PAYMENT_TOKEN),
                leakedMaster: Boolean(env.CAPABILITIES?.MASTER_ROOT_KEY),
              });
            }
          };`,
        }),
      });

      const trustedOut = (await (
        await fetch(`${baseUrl}/v1/invoke/${tenantGood}/trusted-cap`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).json()) as { result?: { hasPayment?: boolean; hasMaster?: boolean } };
      const untrustedOut = (await (
        await fetch(`${baseUrl}/v1/invoke/${tenantGood}/untrusted-cap`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).json()) as { result?: { leakedPayment?: boolean; leakedMaster?: boolean } };

      checks.push({
        id: "func-secret-vault-scope",
        name: "Capability vault grants PAYMENT_TOKEN only to trusted plugin and blocks untrusted",
        category: "functional",
        passed:
          trustedOut.result?.hasPayment === true &&
          trustedOut.result?.hasMaster === false &&
          untrustedOut.result?.leakedPayment === false &&
          untrustedOut.result?.leakedMaster === false,
        weight: 2,
        durationMs: Date.now() - tSecret,
        detail: `trusted=${JSON.stringify(trustedOut.result)} untrusted=${JSON.stringify(untrustedOut.result)}`,
      });

      // 4. Noisy-neighbor fault isolation & circuit breaker
      const tBreaker = Date.now();
      await fetch(`${baseUrl}/v1/plugins`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tenantId: tenantBad,
          pluginId: "crashy",
          version: "1.0.0",
          code: `export default {
            fetch() { throw new Error("kaboom"); }
          };`,
        }),
      });
      // Trip breaker (3 failures)
      for (let i = 0; i < 3; i++) {
        await fetch(`${baseUrl}/v1/invoke/${tenantBad}/crashy`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
      }
      const openRes = await fetch(`${baseUrl}/v1/invoke/${tenantBad}/crashy`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const openJson = (await openRes.json().catch(() => ({}))) as {
        error?: string;
      };
      const goodStillOk = await fetch(
        `${baseUrl}/v1/invoke/${tenantGood}/price-calc`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "ping", payload: { amount: 5 } }),
        },
      );
      checks.push({
        id: "conc-noisy-neighbor-breaker",
        name: "Bad tenant trips circuit breaker (503) while good tenant stays healthy",
        category: "concurrency",
        passed:
          openRes.status === 503 &&
          openJson.error === "circuit_open" &&
          goodStillOk.ok,
        weight: 3,
        durationMs: Date.now() - tBreaker,
        detail: `badStatus=${openRes.status} badErr=${openJson.error} goodOk=${goodStillOk.ok}`,
      });

      // 5. 150-request warm invoke throughput benchmark
      const totalOps = 150;
      const samples: number[] = [];
      let errors = 0;
      const endInvoke = ctx.meter.begin("invoke");
      const tLoad = performance.now();
      let nextIdx = 0;
      await Promise.all(
        Array.from({ length: 15 }, async () => {
          while (true) {
            const idx = nextIdx++;
            if (idx >= totalOps) break;
            const t0 = performance.now();
            const r = await fetch(
              `${baseUrl}/v1/invoke/${tenantGood}/price-calc`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ event: "calc", payload: { amount: idx } }),
              },
            );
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
      endInvoke(totalOps);

      return {
        checks,
        latency,
        workloadOps: totalOps,
        estimatedDoRequests: totalOps + 12,
        estimatedQueueMessages: totalOps,
        estimatedR2ClassAOps: 5,
        estimatedR2ClassBOps: 5,
        estimatedD1Queries: totalOps + 6,
        estimatedD1RowsRead: totalOps * 2,
        estimatedD1RowsWritten: 10,
      };
    } finally {
      canaryServer.close();
    }
  },
};

export default sandboxedPluginMeshTask;
