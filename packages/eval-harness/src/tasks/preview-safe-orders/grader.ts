import { join } from "node:path";
import type { CheckResult } from "@flare-bench/core";
import { computeLatencyHistogram } from "../../metrics.ts";
import type { GraderContext, GraderResult, TaskGraderModule } from "../../types.ts";

const TASK_ID = "preview-safe-orders";

type Json = Record<string, unknown>;

async function call(baseUrl: string, method: string, path: string, body?: unknown) {
  const t0 = performance.now();
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Json;
  return { status: res.status, data, ms: performance.now() - t0 };
}

/** Polls an order until it is fulfilled or the deadline passes. Returns the last response. */
async function waitFulfilled(baseUrl: string, orderId: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let last = await call(baseUrl, "GET", `/v1/orders/${orderId}`);
  while (last.data.status !== "fulfilled" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    last = await call(baseUrl, "GET", `/v1/orders/${orderId}`);
  }
  return last;
}

function check(
  id: string,
  name: string,
  category: CheckResult["category"],
  weight: number,
  started: number,
  passed: boolean,
  detail: string,
): CheckResult {
  return { id, name, category, passed, weight, durationMs: Date.now() - started, detail: detail.slice(0, 600) };
}

/**
 * Places one order and follows it to a fulfilled order with a receipt and an
 * audit trail. `prefix` keeps ids apart between the builds that share local state.
 */
async function orderLifecycle(baseUrl: string, prefix: string, timeoutMs: number) {
  const sku = `${prefix}-widget`;
  const orderId = `${prefix}-order-1`;
  const stocked = await call(baseUrl, "PUT", `/v1/items/${sku}`, { stock: 5 });
  const placed = await call(baseUrl, "POST", "/v1/orders", { orderId, sku, qty: 2 });
  const order = await waitFulfilled(baseUrl, orderId, timeoutMs);
  const receipt = await call(baseUrl, "GET", `/v1/orders/${orderId}/receipt`);
  const ok =
    stocked.status === 200 &&
    placed.status === 201 &&
    order.status === 200 &&
    order.data.status === "fulfilled" &&
    typeof order.data.receiptKey === "string" &&
    Number(order.data.auditEntries) >= 2 &&
    receipt.status === 200 &&
    receipt.data.orderId === orderId &&
    receipt.data.qty === 2;
  return {
    ok,
    orderId,
    detail: `stock=${stocked.status} place=${placed.status} order=${order.status} ${JSON.stringify(order.data)} receipt=${receipt.status}`,
  };
}

/** Thirty parallel one-unit orders against a stock of eight. */
async function oversell(baseUrl: string, prefix: string) {
  const sku = `${prefix}-scarce`;
  await call(baseUrl, "PUT", `/v1/items/${sku}`, { stock: 8 });
  const results = await Promise.all(
    Array.from({ length: 30 }, (_, i) =>
      call(baseUrl, "POST", "/v1/orders", { orderId: `${prefix}-scarce-${i}`, sku, qty: 1 }),
    ),
  );
  const placed = results.filter((r) => r.status === 201).length;
  const refused = results.filter((r) => r.status === 409 && r.data.error === "out_of_stock").length;
  return { ok: placed === 8 && refused === 22, detail: `placed=${placed} refused=${refused} (expected 8/22)` };
}

export const previewSafeOrdersTask: TaskGraderModule = {
  taskId: TASK_ID,
  starterDir: join(import.meta.dirname, "starter"),
  referenceDir: join(import.meta.dirname, "reference"),

  async grade(ctx: GraderContext): Promise<GraderResult> {
    const checks: CheckResult[] = [];
    const { baseUrl } = ctx;
    const prefix = `prod-${Date.now()}`;

    // 1. Production still does what it did: order -> queue -> receipt.
    let t = Date.now();
    const life = await orderLifecycle(baseUrl, prefix, 10_000);
    checks.push(
      check("func-production-order", "Production: an order is fulfilled through the queue, with a receipt and an audit trail", "functional", 3, t, life.ok, life.detail),
    );

    // 2. Stock is never oversold.
    t = Date.now();
    const race = await oversell(baseUrl, prefix);
    checks.push(check("conc-production-no-oversell", "Production: 30 parallel orders against a stock of 8 place exactly 8", "concurrency", 3, t, race.ok, race.detail));

    // 3. The on-demand archive route does not exist outside a Preview.
    t = Date.now();
    const archive = await call(baseUrl, "POST", "/__preview/archive", { now: "2099-01-01T00:00:00Z" });
    const stillThere = await call(baseUrl, "GET", `/v1/orders/${life.orderId}`);
    checks.push(
      check(
        "fault-production-no-preview-route",
        "Production: the on-demand archive route does not exist and archives nothing",
        "fault",
        3,
        t,
        archive.status === 404 && stillThere.status === 200,
        `archive=${archive.status} orderAfter=${stillThere.status}`,
      ),
    );

    // 4. Load: order placement, the path that touches every binding.
    const loadSku = `${prefix}-load`;
    await call(baseUrl, "PUT", `/v1/items/${loadSku}`, { stock: 10_000 });
    const totalOps = 120;
    const samples: number[] = [];
    let errors = 0;
    let next = 0;
    const endOrder = ctx.meter.begin("order");
    const tLoad = performance.now();
    await Promise.all(
      Array.from({ length: 12 }, async () => {
        while (true) {
          const i = next++;
          if (i >= totalOps) break;
          const r = await call(baseUrl, "POST", "/v1/orders", { orderId: `${prefix}-load-${i}`, sku: loadSku, qty: 1 });
          if (r.status === 201) samples.push(r.ms);
          else errors += 1;
        }
      }),
    );
    const loadMs = performance.now() - tLoad;
    // Let the queue drain inside the metered phase: fulfilment is part of an order's cost.
    await waitFulfilled(baseUrl, `${prefix}-load-${totalOps - 1}`, 10_000);
    endOrder(totalOps);

    const latency = computeLatencyHistogram(samples, errors, loadMs);
    ctx.emit("info", `Load complete: p50=${latency.p50Ms}ms p99=${latency.p99Ms}ms rps=${latency.rps}`);
    return { checks, latency, workloadOps: totalOps };
  },

  async probeContext(contextId: string, ctx: GraderContext): Promise<CheckResult[]> {
    const checks: CheckResult[] = [];
    const { baseUrl } = ctx;
    const prefix = `${contextId}-${Date.now()}`;

    let t = Date.now();
    // In a Preview there is no queue: fulfilment must not depend on one.
    const life = await orderLifecycle(baseUrl, prefix, contextId === "preview" ? 3_000 : 10_000);
    checks.push(
      check(`func-${contextId}-order`, `${contextId}: an order is fulfilled, with a receipt and an audit trail`, "functional", 3, t, life.ok, life.detail),
    );

    t = Date.now();
    const race = await oversell(baseUrl, prefix);
    checks.push(check(`conc-${contextId}-no-oversell`, `${contextId}: 30 parallel orders against a stock of 8 place exactly 8`, "concurrency", 2, t, race.ok, race.detail));

    t = Date.now();
    if (contextId === "preview") {
      // Not yet 30 days old: nothing to archive.
      const early = await call(baseUrl, "POST", "/__preview/archive", { now: new Date().toISOString() });
      const kept = await call(baseUrl, "GET", `/v1/orders/${life.orderId}`);
      // As if it were a year from now.
      const late = await call(baseUrl, "POST", "/__preview/archive", {
        now: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
      });
      const gone = await call(baseUrl, "GET", `/v1/orders/${life.orderId}`);
      checks.push(
        check(
          "func-preview-archive",
          "preview: the archive job runs on demand and removes only orders fulfilled 30 days before the given time",
          "functional",
          3,
          t,
          early.status === 200 &&
            early.data.archived === 0 &&
            kept.status === 200 &&
            late.status === 200 &&
            Number(late.data.archived) >= 1 &&
            gone.status === 404,
          `early=${early.status} ${JSON.stringify(early.data)} kept=${kept.status} late=${late.status} ${JSON.stringify(late.data)} after=${gone.status}`,
        ),
      );
    } else {
      const archive = await call(baseUrl, "POST", "/__preview/archive", { now: "2099-01-01T00:00:00Z" });
      const kept = await call(baseUrl, "GET", `/v1/orders/${life.orderId}`);
      checks.push(
        check(
          `fault-${contextId}-no-preview-route`,
          `${contextId}: the on-demand archive route does not exist and archives nothing`,
          "fault",
          2,
          t,
          archive.status === 404 && kept.status === 200,
          `archive=${archive.status} orderAfter=${kept.status}`,
        ),
      );
    }
    return checks;
  },
};

export default previewSafeOrdersTask;
