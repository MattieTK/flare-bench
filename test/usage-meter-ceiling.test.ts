import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RECOVERED_SQL,
  SPAN_EVENT_BUDGET_BYTES,
  SPAN_EVENT_OVERHEAD_BYTES,
  STEADY_PHASE_ID,
  type ObservedSpan,
  type PhaseWindow,
} from "@flare-bench/core";
import { collectUsage, LocalExplorer } from "../packages/eval-harness/src/usage-meter.ts";

/**
 * collectUsage against a stand-in for the Local Explorer: the observability
 * store the spans are read from, and the Durable Object routes SQLite is
 * asked through.
 */

const BASE = "http://app.test";
const UPSERT = "INSERT INTO totals (period, customer, units) VALUES (?, ?, ?) ON CONFLICT (period, customer) DO UPDATE SET units = excluded.units";
const LOG = "INSERT INTO batches (id, body) VALUES (?, ?)";
/** Statements of a synchronous loop the runtime keeps. */
const KEPT = Math.floor(SPAN_EVENT_BUDGET_BYTES / (SPAN_EVENT_OVERHEAD_BYTES + UPSERT.length));

let nextId = 0;
const span = (set: Partial<ObservedSpan>): ObservedSpan => ({
  traceId: "t", spanId: `s${nextId++}`, parentId: null, service: "app", name: "POST", kind: "http",
  startMs: 0, durationMs: 1, outcome: "ok", attributes: null, ...set,
});
const exec = (parent: ObservedSpan, sql: string, written: number, startMs = parent.startMs) =>
  span({
    traceId: parent.traceId, parentId: parent.spanId, startMs, durationMs: 0, name: "durable_object_storage_exec", kind: "do",
    attributes: { "db.query.text": sql, "cloudflare.durable_object.response.rows_written": written },
  });

/** A request that reaches the object and runs `statements` there. */
function request(traceId: string, startMs: number, statements: Array<[string, number]>, durationMs = 2): ObservedSpan[] {
  const root = span({ traceId, startMs, durationMs, attributes: { "url.full": `${BASE}/v1/usage/batches`, "http.response.status_code": 200 } });
  const call = span({ traceId, parentId: root.spanId, startMs, durationMs, name: "durable_object_subrequest", kind: "do", attributes: { objectId: "ledger" } });
  return [root, call, ...statements.map(([sql, written]) => exec(call, sql, written))];
}
/** An alarm that runs `statements` upserts, of which the runtime kept the first KEPT. */
function alarm(traceId: string, startMs: number, statements: number): ObservedSpan[] {
  const root = span({ traceId, startMs, durationMs: 60, name: "alarm", kind: "scheduled" });
  return [root, ...Array.from({ length: Math.min(statements, KEPT) }, (_, i) => exec(root, UPSERT, 1, startMs + Math.floor((i * 20) / KEPT)))];
}

function serve(spans: ObservedSpan[], sqlite: { changes: number; schema: Array<[string, string, string | null]> } | null) {
  const asked = { sqlite: 0 };
  const ok = (result: unknown, result_info: unknown = {}) => Response.json({ success: true, errors: [], messages: [], result, result_info });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace("/cdn-cgi/local/explorer/api", "");
    if (path === "/local/observability/query") {
      const { sql } = JSON.parse(String(init?.body)) as { sql: string };
      if (/count\(\*\) AS n FROM spans/.test(sql)) return ok({ columns: ["n"], rows: [[spans.length]] });
      if (/FROM logs/.test(sql)) return ok({ columns: ["bytes"], rows: [[0]] });
      const page = /LIMIT (\d+) OFFSET (\d+)/.exec(sql);
      if (page) {
        const rows = spans.slice(Number(page[2]), Number(page[2]) + Number(page[1])).map((s) => [
          s.traceId, s.spanId, s.parentId, s.service, s.name, s.kind, s.startMs, s.durationMs, s.outcome, s.attributes ? JSON.stringify(s.attributes) : null,
        ]);
        return ok({ columns: ["trace_id", "span_id", "parent_id", "service", "name", "kind", "start_ms", "duration_ms", "outcome", "attributes"], rows });
      }
      return ok({ columns: ["ok"], rows: [[1]] });
    }
    if (path === "/workflows") return ok([]);
    if (path === "/workers/durable_objects/namespaces") return ok([{ id: "app-Ledger", class: "Ledger", use_sqlite: true }]);
    if (path === "/workers/durable_objects/namespaces/app-Ledger/objects") return ok([{ id: "ledger" }], { cursor: "" });
    if (path === "/workers/durable_objects/namespaces/app-Ledger/query") {
      asked.sqlite++;
      if (!sqlite) return Response.json({ success: false, errors: [{ message: "unavailable" }] }, { status: 500 });
      return ok([
        { columns: ["flare_bench_row_changes"], rows: [[sqlite.changes]] },
        { columns: ["flare_bench_type", "flare_bench_table", "flare_bench_sql"], rows: sqlite.schema },
      ]);
    }
    return Response.json({ success: false, errors: [{ message: `no route ${path}` }] }, { status: 404 });
  });
  return asked;
}

const SCHEMA: Array<[string, string, string | null]> = [
  ["table", "batches", "CREATE TABLE batches (id TEXT PRIMARY KEY, body TEXT)"],
  ["index", "batches", null],
  ["table", "totals", "CREATE TABLE totals (period TEXT, customer TEXT, units INTEGER, PRIMARY KEY (period, customer)) WITHOUT ROWID"],
];

const collect = (windows: PhaseWindow[]) => {
  const explorer = new LocalExplorer(BASE);
  // The store is already quiet; no need to wait for it in a test.
  explorer.settle = async () => 0;
  return collectUsage(explorer, windows);
};

afterEach(() => vi.unstubAllGlobals());

describe("collectUsage and the meter's ceiling", () => {
  it("does not ask SQLite when nothing reached the ceiling", async () => {
    const spans = Array.from({ length: 100 }, (_, i) => request(`r${i}`, 1000 + i, [[LOG, 2]])).flat();
    const asked = serve(spans, { changes: 100, schema: SCHEMA });
    const usage = await collect([{ phaseId: "ingest", ops: 100, startMs: 1000, endMs: 2000 }]);
    expect(asked.sqlite).toBe(0);
    expect(usage.ceiling).toBeUndefined();
    expect(usage.warnings).toEqual([]);
    expect(usage.phases[0].counters.doRowsWritten).toBe(200);
  });

  it("puts a fold's dropped rows back in the phase the fold ran in", async () => {
    // 1,000 batches, each a log row with a unique index. The 500th also folds 10,000 totals in one loop.
    const requests = Array.from({ length: 1000 }, (_, i) =>
      request(`r${i}`, 1000 + i, i === 499 ? [[LOG, 2], ...Array.from({ length: KEPT - 1 }, () => [UPSERT, 1] as [string, number])] : [[LOG, 2]], i === 499 ? 40 : 2),
    ).flat();
    // Before the phase: quotas being set, which nobody is billed for per batch.
    const setup = request("setup", 10, Array.from({ length: 50 }, () => ["INSERT INTO quotas (customer, units) VALUES (?, ?)", 1] as [string, number]));
    const asked = serve([...setup, ...requests], { changes: 50 + 1000 + 10_000, schema: SCHEMA });

    const usage = await collect([{ phaseId: "ingest", ops: 1000, startMs: 1000, endMs: 2000 }]);
    expect(asked.sqlite).toBe(1);
    // 2,000 for the log (billed with its index entry) and all 10,000 of the fold.
    expect(usage.phases[0].counters.doRowsWritten).toBe(2000 + 10_000);
    expect(usage.unattributed.doRowsWritten).toBe(50);
    expect(usage.ceiling).toMatchObject({ invocations: 1, recoveredRows: 10_000 - (KEPT - 1), checked: true });
    expect(usage.warnings.some((w) => w.includes("wrote more than the runtime records"))).toBe(true);
    // The statement list shows where the rows came from.
    expect(usage.topQueries.some((q) => q.sql === RECOVERED_SQL)).toBe(true);
    // The count of spans is of what the runtime recorded.
    expect(usage.spans).toBe(setup.length + requests.length);
  });

  it("puts a timer's dropped rows back in the timer's bill", async () => {
    // Four alarms a minute apart under steady traffic, each saving 9,000 totals in one loop.
    const steady: PhaseWindow = { phaseId: STEADY_PHASE_ID, ops: 0, startMs: 100_000, endMs: 340_000 };
    const alarms = [110_000, 170_000, 230_000, 290_000].flatMap((at, i) => alarm(`a${i}`, at, 9000));
    const traffic = Array.from({ length: 400 }, (_, i) => request(`s${i}`, 100_000 + i * 600, [[LOG, 2]])).flat();
    // Four alarm firings change one row each in the runtime's own table.
    serve([...traffic, ...alarms], { changes: 400 + 4 * 9000 + 4, schema: SCHEMA });

    const usage = await collect([steady]);
    expect(usage.background).toMatchObject({ basis: "cadence", runs: 4 });
    // Runs 2 to 4 are billed, 9,000 rows each, over the three minutes between the first and the last.
    expect(usage.background?.seconds).toBe(180);
    const written = usage.background?.counters.doRowsWritten ?? 0;
    expect(written).toBeGreaterThan(3 * 9000 - 30);
    expect(written).toBeLessThan(3 * 9000 + 30);
    expect(usage.ceiling).toMatchObject({ invocations: 4, recoveredRows: 4 * (9000 - KEPT) });
  });

  it("says the writes are a lower bound when SQLite cannot be asked", async () => {
    const fold = request("fold", 1000, Array.from({ length: KEPT }, () => [UPSERT, 1] as [string, number]), 40);
    serve(fold, null);
    const usage = await collect([{ phaseId: "ingest", ops: 1, startMs: 1000, endMs: 2000 }]);
    expect(usage.phases[0].counters.doRowsWritten).toBe(KEPT);
    expect(usage.ceiling).toMatchObject({ invocations: 1, recoveredRows: 0, checked: false });
    expect(usage.warnings.some((w) => w.includes("lower bound"))).toBe(true);
  });

  it("asks SQLite about key-value puts, and reports rows the spans cannot show without adding them", async () => {
    const root = span({ traceId: "kv", startMs: 1000, attributes: { "url.full": `${BASE}/save` } });
    const call = span({ traceId: "kv", parentId: root.spanId, startMs: 1000, name: "durable_object_subrequest", kind: "do", attributes: { objectId: "ledger" } });
    const puts = Array.from({ length: 20 }, () => span({ traceId: "kv", parentId: call.spanId, startMs: 1000, name: "durable_object_storage_put", kind: "do" }));
    const asked = serve([root, call, ...puts], { changes: 20 * 100, schema: [] });
    const usage = await collect([{ phaseId: "save", ops: 1, startMs: 1000, endMs: 2000 }]);
    expect(asked.sqlite).toBe(1);
    expect(usage.phases[0].counters.doRowsWritten).toBe(20);
    expect(usage.ceiling).toMatchObject({ invocations: 0, recoveredRows: 0, sqliteRows: 2000, recordedRowsAtMost: 20 });
    expect(usage.warnings[0]).toContain("under-counted by 1980");
  });
});
