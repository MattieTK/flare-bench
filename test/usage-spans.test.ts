import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  attributeSpansToPhases,
  primaryPhase,
  unionLength,
  usageFromSpans,
  type MeasuredUsage,
  type ObservedSpan,
} from "@flare-bench/core";
import { collectUsage, createPhaseMeter, LocalExplorer } from "@flare-bench/eval-harness";

let seq = 0;
function span(
  kind: string,
  name: string,
  extra: Partial<ObservedSpan> & { attrs?: Record<string, unknown> } = {},
): ObservedSpan {
  const { attrs, ...rest } = extra;
  seq++;
  return {
    traceId: `t${seq}`,
    spanId: `s${seq}`,
    parentId: null,
    service: "app",
    name,
    kind,
    startMs: seq,
    durationMs: 1,
    outcome: "ok",
    attributes: attrs ?? null,
    ...rest,
  };
}

const d1 = (op: string, sql: string, read: number, written: number, batch?: number) =>
  span("d1", `d1_${op}`, {
    parentId: "x",
    attrs: {
      "db.operation.name": op,
      "db.query.text": sql,
      "cloudflare.d1.response.rows_read": read,
      "cloudflare.d1.response.rows_written": written,
      ...(batch ? { "db.operation.batch.size": batch } : {}),
    },
  });

describe("usageFromSpans", () => {
  it("counts a request whose own span was never stored, once, from its children", () => {
    const kept = span("http", "POST");
    const child = (parentId: string, traceId: string) =>
      span("kv", "kv_get", { parentId, traceId });
    const usage = usageFromSpans([
      kept,
      child(kept.spanId, kept.traceId),
      child("lost-1", "trace-a"),
      child("lost-1", "trace-a"),
      child("lost-2", "trace-b"),
    ]);
    expect(usage.inferredRequests).toBe(2);
    expect(usage.counters.workerRequests).toBe(3);
  });

  it("does not infer a request when the parent is in another phase's spans", () => {
    const root = span("http", "POST");
    const late = span("kv", "kv_get", { parentId: root.spanId, traceId: root.traceId });
    const usage = usageFromSpans([late], { ancestry: [root, late] });
    expect(usage.inferredRequests).toBe(0);
    expect(usage.counters.workerRequests).toBe(0);
  });

  it("counts Worker requests at the root only", () => {
    const root = span("http", "GET", { attrs: { "http.response.status_code": 200 } });
    const viaBinding = span("http", "GET", { parentId: root.spanId, service: "other" });
    const queueBatch = span("queue", "queue");
    const cron = span("scheduled", "scheduled");
    const { counters } = usageFromSpans([root, viaBinding, queueBatch, cron]);
    // The Service Binding hop is free; the queue batch and cron are invocations.
    expect(counters.workerRequests).toBe(3);
  });

  it("bills Durable Object requests, alarms and overlapping duration once", () => {
    const a1 = span("do", "durable_object_subrequest", {
      startMs: 0,
      durationMs: 100,
      attrs: { objectId: "A" },
    });
    const a2 = span("do", "durable_object_subrequest", {
      startMs: 50,
      durationMs: 100,
      attrs: { objectId: "A" },
    });
    const b = span("do", "durable_object_subrequest", {
      startMs: 0,
      durationMs: 40,
      attrs: { objectId: "B" },
    });
    const alarm = span("scheduled", "alarm", { startMs: 500, durationMs: 10 });
    const rpc = span("jsrpc", "jsrpc", { parentId: a1.spanId });
    const { counters } = usageFromSpans([a1, a2, b, alarm, rpc]);
    expect(counters.doRequests).toBe(4);
    expect(counters.workerRequests).toBe(0);
    // A: union of [0,100) and [50,150) = 150; B: 40; alarm: 10.
    expect(counters.doActiveMs).toBe(200);
    expect(counters.doObjects).toBe(2);
    expect(counters.doBusiestShare).toBeCloseTo(0.667, 3);
  });

  it("takes D1 rows from the runtime and counts batch statements", () => {
    const { counters, topQueries } = usageFromSpans([
      d1("run", "INSERT INTO t VALUES (?)", 0, 3),
      d1("batch", "INSERT INTO t VALUES (?)\nINSERT INTO t VALUES (?)", 0, 6, 2),
      d1("first", "SELECT * FROM t WHERE id = ?", 1, 0),
    ]);
    expect(counters.d1Queries).toBe(4);
    expect(counters.d1RowsRead).toBe(1);
    expect(counters.d1RowsWritten).toBe(9);
    expect(counters.d1ScanQueries).toBe(0);
    // The batch is keyed by its statement shape, so it merges with the single insert.
    expect(topQueries[0]).toMatchObject({
      store: "d1",
      sql: "INSERT INTO t VALUES (?)",
      calls: 2,
      rowsWritten: 9,
    });
  });

  it("flags reads far larger than the result as scans, only when the bound is knowable", () => {
    const { counters, topQueries } = usageFromSpans([
      d1("first", "SELECT * FROM users WHERE email = ?", 5000, 0),
      d1("all", "SELECT * FROM events WHERE tenant = ? ORDER BY ts DESC LIMIT 20", 9000, 0),
      d1("all", "SELECT * FROM events WHERE tenant = ? LIMIT 20", 20, 0),
      // No LIMIT: the result may legitimately be 9000 rows.
      d1("all", "SELECT * FROM events WHERE tenant = ?", 9000, 0),
      // Writes are never scans by this rule.
      d1("run", "UPDATE events SET seen = 1", 9000, 9000),
    ]);
    expect(counters.d1ScanQueries).toBe(2);
    expect(topQueries.filter((q) => q.scans > 0).map((q) => q.sql)).toEqual([
      "SELECT * FROM events WHERE tenant = ? ORDER BY ts DESC LIMIT 20",
      "SELECT * FROM users WHERE email = ?",
    ]);
  });

  it("counts Durable Object SQL rows and ignores the runtime's own statements", () => {
    const exec = (sql: string, read: number, written: number) =>
      span("do", "durable_object_storage_exec", {
        attrs: {
          "db.query.text": sql,
          "cloudflare.durable_object.response.rows_read": read,
          "cloudflare.durable_object.response.rows_written": written,
        },
      });
    const { counters } = usageFromSpans([
      exec("SELECT * FROM state WHERE id = 1", 1, 0),
      exec("UPDATE state SET n = ? WHERE id = 1", 1, 1),
      exec("INSERT OR REPLACE INTO __miniflare_do_name (id, name) VALUES (1, ?)", 1, 1),
      span("do", "durable_object_storage_get"),
      span("do", "durable_object_storage_put"),
      span("do", "durable_object_storage_setAlarm"),
      span("do", "durable_object_storage_getAlarm"),
    ]);
    expect(counters.doRowsRead).toBe(3);
    expect(counters.doRowsWritten).toBe(3);
  });

  it("prices the key-value interface that returns no promise the same as the one that does", () => {
    // `ctx.storage.kv.get(...)`: recorded under names of its own.
    const { counters, unmapped } = usageFromSpans([
      span("do", "durable_object_storage_kv_get"),
      span("do", "durable_object_storage_kv_get"),
      span("do", "durable_object_storage_kv_list"),
      span("do", "durable_object_storage_kv_put"),
      span("do", "durable_object_storage_kv_delete"),
    ]);
    expect(counters.doRowsRead).toBe(3);
    expect(counters.doRowsWritten).toBe(2);
    expect(unmapped).toEqual({});
  });

  it("still reports a storage operation it has no price for", () => {
    const { unmapped } = usageFromSpans([span("do", "durable_object_storage_kv_frobnicate")]);
    expect(unmapped).toEqual({ durable_object_storage_kv_frobnicate: 1 });
  });

  it("maps KV, R2 and Queue operations to their billing classes", () => {
    const kv = (name: string, keys = 1) =>
      span("kv", name, { attrs: { "cloudflare.kv.query.keys.count": keys } });
    const r2 = (op: string) => span("r2", "r2_op", { attrs: { "cloudflare.r2.operation": op } });
    const { counters, unmapped } = usageFromSpans([
      kv("kv_get"),
      kv("kv_get", 10),
      kv("kv_put"),
      kv("kv_delete"),
      kv("kv_list"),
      r2("PutObject"),
      r2("ListObjectsV2"),
      r2("GetObject"),
      r2("HeadObject"),
      r2("DeleteObject"),
      r2("SomethingNew"),
      span("queue", "queue_send"),
      span("queue", "queue_send"),
    ]);
    expect(counters.kvReads).toBe(11);
    expect(counters.kvWrites).toBe(1);
    expect(counters.kvDeletes).toBe(1);
    expect(counters.kvLists).toBe(1);
    expect(counters.r2ClassA).toBe(2);
    expect(counters.r2Lists).toBe(1);
    expect(counters.r2ClassB).toBe(2);
    expect(counters.queueMessages).toBe(2);
    // write + read + delete per message
    expect(counters.queueOperations).toBe(6);
    expect(unmapped).toEqual({ "r2:SomethingNew": 1 });
  });

  it("separates hibernating sockets from ones the object must hold open", () => {
    const upgrade = () => span("http", "GET", { attrs: { "http.response.status_code": 101 } });
    const hibernating = usageFromSpans([
      upgrade(),
      upgrade(),
      span("websocket", "hibernatableWebSocket"),
      span("websocket", "hibernatableWebSocket"),
      span("websocket", "hibernatableWebSocket"),
    ]).counters;
    expect(hibernating.wsHibernatable).toBe(2);
    expect(hibernating.wsStandard).toBe(0);
    expect(hibernating.doWsMessages).toBe(3);

    const held = usageFromSpans([upgrade(), upgrade()]).counters;
    expect(held.wsStandard).toBe(2);
    expect(held.wsHibernatable).toBe(0);
  });

  it("keeps unpriced operations and unknown spans visible", () => {
    const usage = usageFromSpans([
      span("cache", "cache_match"),
      span("cache", "cache_put"),
      span("fetch", "fetch"),
      span("mystery", "new_binding_op"),
    ]);
    expect(usage.unpriced).toEqual({ cache_match: 1, cache_put: 1, outbound_fetch: 1 });
    expect(usage.unmapped).toEqual({ "mystery/new_binding_op": 1 });
    expect(usage.counters.workerRequests).toBe(0);
  });
});

describe("usageFromSpans on a real workflow trace", () => {
  const spans = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "fixtures", "spans-workflow-etl.json"), "utf8"),
  ) as ObservedSpan[];

  it("excludes the Workflows engine's own Durable Object bookkeeping", () => {
    const naive = usageFromSpans(spans).counters;
    const aware = usageFromSpans(spans, {
      workflowServices: ["etl-pipeline-workflow"],
    }).counters;

    // The engine's KV-style get/put calls and its subrequests disappear…
    expect(naive.doRowsRead).toBeGreaterThan(aware.doRowsRead + 60);
    expect(naive.doRequests).toBeGreaterThan(aware.doRequests);
    // …but the app's own Durable Object (dedupe + transient-attempt calls made
    // from inside a workflow step) is still billed.
    expect(aware.doRequests).toBe(6);
    expect(aware.doRowsRead).toBeGreaterThan(0);
    // Work done inside steps against other bindings is the app's, in both views.
    expect(aware.r2ClassA).toBe(naive.r2ClassA);
    expect(aware.d1RowsWritten).toBe(naive.d1RowsWritten);
    expect(aware.r2ClassA).toBe(7);
    expect(aware.queueMessages).toBe(2);
  });

  it("recognises every span type the runtime emitted", () => {
    const usage = usageFromSpans(spans, { workflowServices: ["etl-pipeline-workflow"] });
    expect(usage.unmapped).toEqual({});
    // 3 ingest POSTs + 6 query GETs + 1 queue consumer batch
    expect(usage.counters.workerRequests).toBe(10);
  });
});

describe("phase attribution", () => {
  it("assigns each span to the window it began in", () => {
    const connect = span("http", "GET", { traceId: "conn", startMs: 5 });
    const early = span("websocket", "hibernatableWebSocket", { traceId: "conn", startMs: 20 });
    const during = span("websocket", "hibernatableWebSocket", { traceId: "conn", startMs: 150 });
    const late = span("http", "GET", { startMs: 400 });
    const { phases, unattributed } = attributeSpansToPhases(
      [connect, early, during, late],
      [
        { phaseId: "edit", ops: 1, startMs: 100, endMs: 200 },
        { phaseId: "read", ops: 1, startMs: 300, endMs: 500 },
      ],
    );
    // A long-lived connection's later messages belong to the phase they happen in.
    expect(phases.map((p) => [p.window.phaseId, p.spans.length])).toEqual([
      ["edit", 1],
      ["read", 1],
    ]);
    expect(unattributed).toEqual([connect, early]);
  });

  it("measures intervals as a union", () => {
    expect(unionLength([])).toBe(0);
    expect(
      unionLength([
        [0, 10],
        [5, 20],
        [30, 40],
        [32, 35],
        [50, 50],
      ]),
    ).toBe(30);
  });

  it("picks the load phase as primary", () => {
    const usage = {
      phases: [
        { phaseId: "setup", ops: 1, counters: {} },
        { phaseId: "load", ops: 200, counters: {} },
      ],
    } as unknown as MeasuredUsage;
    expect(primaryPhase(usage)?.phaseId).toBe("load");
    expect(primaryPhase({ phases: [] } as unknown as MeasuredUsage)).toBeNull();
  });
});

describe("collectUsage against a fake explorer", () => {
  let server: Server;
  let baseUrl = "";
  const state = { spans: [] as ObservedSpan[], cleared: 0, logs: [] as Array<[number, string]> };

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const path = (req.url ?? "").replace("/cdn-cgi/local/explorer/api", "").split("?")[0];
        const ok = (result: unknown) => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ success: true, errors: [], result }));
        };
        if (path === "/local/observability/clear") {
          state.cleared++;
          state.spans = [];
          return ok({ success: true });
        }
        if (path === "/local/observability/query") {
          const sql = String(JSON.parse(body).sql);
          if (/count\(\*\) AS n FROM spans/.test(sql)) {
            return ok({ columns: ["n"], rows: [[state.spans.length]] });
          }
          if (/FROM logs/.test(sql)) {
            const [, lo, hi] = sql.match(/ts_ms >= (\d+) AND ts_ms < (\d+)/) ?? [];
            const bytes = state.logs
              .filter(([ts]) => ts >= Number(lo) && ts < Number(hi))
              .reduce((s, [, m]) => s + m.length, 0);
            return ok({ columns: ["bytes"], rows: [[bytes]] });
          }
          if (/FROM spans ORDER BY/.test(sql)) {
            const [, limit, offset] = sql.match(/LIMIT (\d+) OFFSET (\d+)/) ?? [];
            const page = state.spans.slice(Number(offset), Number(offset) + Number(limit));
            return ok({
              columns: [
                "trace_id", "span_id", "parent_id", "service", "name", "kind",
                "start_ms", "duration_ms", "outcome", "attributes",
              ],
              rows: page.map((s) => [
                s.traceId, s.spanId, s.parentId, s.service, s.name, s.kind,
                s.startMs, s.durationMs, s.outcome,
                s.attributes ? JSON.stringify(s.attributes) : null,
              ]),
            });
          }
          return ok({ columns: ["ok"], rows: [[1]] });
        }
        if (path === "/workflows") return ok([{ name: "wf" }]);
        if (path === "/workflows/wf/instances") {
          return ok([{ id: "i1", created_on: new Date(1500).toISOString() }]);
        }
        if (path === "/workflows/wf/instances/i1") return ok({ step_count: 3 });
        res.statusCode = 404;
        res.end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("pages spans, attributes them to phases and adds workflow steps and logs", async () => {
    const explorer = new LocalExplorer(baseUrl);
    expect(await explorer.available()).toBe(true);
    await explorer.clear();
    expect(state.cleared).toBe(1);

    // 12 requests in the load window (each writing one D1 row), 2 outside it.
    const mk = (startMs: number, i: number): ObservedSpan[] => {
      const root = span("http", "POST", { startMs, traceId: `req${startMs}-${i}` });
      return [
        root,
        {
          ...d1("run", "INSERT INTO t VALUES (?)", 0, 1),
          startMs: startMs + 1,
          parentId: root.spanId,
          traceId: root.traceId,
        },
      ];
    };
    state.spans = [
      ...mk(500, 0),
      ...Array.from({ length: 12 }, (_, i) => mk(1000 + i * 10, i)).flat(),
      ...mk(2500, 0),
    ];
    state.logs = [
      [1100, "x".repeat(40)],
      [2600, "y".repeat(10)],
    ];

    const usage = await collectUsage(
      Object.assign(explorer, { settle: async () => state.spans.length }),
      [{ phaseId: "write", ops: 12, startMs: 1000, endMs: 2000 }],
    );
    // Page size smaller than the span count exercises paging.
    expect((await explorer.spans(5)).length).toBe(28);

    expect(usage.spans).toBe(28);
    expect(usage.warnings).toEqual([]);
    expect(usage.phases).toHaveLength(1);
    const write = usage.phases[0];
    expect(write.counters.workerRequests).toBe(12);
    expect(write.counters.d1RowsWritten).toBe(12);
    expect(write.counters.workflowInstances).toBe(1);
    expect(write.counters.workflowSteps).toBe(3);
    expect(write.counters.logBytes).toBe(40);
    expect(usage.unattributed.workerRequests).toBe(2);
    expect(usage.unattributed.logBytes).toBe(10);
    expect(usage.unattributed.workflowSteps).toBe(0);
    expect(usage.total.workerRequests).toBe(14);
    expect(usage.total.workflowSteps).toBe(3);
  });

  it("warns when the runtime recorded fewer requests than the grader made", async () => {
    const explorer = Object.assign(new LocalExplorer(baseUrl), {
      settle: async () => state.spans.length,
    });
    state.spans = state.spans.filter((s) => s.startMs < 1050 || s.startMs >= 2000);
    const usage = await collectUsage(explorer, [
      { phaseId: "write", ops: 12, startMs: 1000, endMs: 2000 },
    ]);
    expect(usage.warnings.join(" ")).toMatch(/spans are missing/);
  });

  it("reports an unavailable store instead of throwing", async () => {
    expect(await new LocalExplorer("http://127.0.0.1:9").available()).toBe(false);
  });
});

describe("createPhaseMeter", () => {
  it("records windows for both styles and closes on failure", async () => {
    const meter = createPhaseMeter();
    const end = meter.begin("a");
    end(5);
    end(99); // second close is ignored
    await meter.phase("b", 2, async () => "ok");
    await expect(
      meter.phase("c", 1, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(meter.windows.map((w) => [w.phaseId, w.ops])).toEqual([
      ["a", 5],
      ["b", 2],
      ["c", 1],
    ]);
    for (const w of meter.windows) expect(w.endMs).toBeGreaterThan(w.startMs);
  });
});

describe("fixture hygiene", () => {
  it("contains no host paths", () => {
    const text = readFileSync(
      join(resolve(import.meta.dirname, "fixtures"), "spans-workflow-etl.json"),
      "utf8",
    );
    expect(text).not.toMatch(/\/Users\/|\/home\//);
  });
});
