import { describe, expect, it } from "vitest";
import type { ObservedSpan } from "@flare-bench/core";
import { auditPlatformLimits, hasLargeGap, limitsCheck, LIMITS_CHECK_ID, PLATFORM_LIMITS } from "../packages/core/src/platform-limits.ts";

let nextId = 0;
const span = (set: Partial<ObservedSpan>): ObservedSpan => ({
  traceId: "t",
  spanId: `s${nextId++}`,
  parentId: null,
  service: "app",
  name: "GET",
  kind: "http",
  startMs: 0,
  durationMs: 1,
  outcome: "ok",
  attributes: null,
  ...set,
});
const under = (parent: ObservedSpan, set: Partial<ObservedSpan>) => span({ traceId: parent.traceId, parentId: parent.spanId, ...set });

const request = (traceId: string, path: string, method = "GET") =>
  span({ traceId, name: method, attributes: { "url.full": `http://127.0.0.1:5000${path}` } });
const d1 = (parent: ObservedSpan, batch = 1) =>
  under(parent, { name: batch > 1 ? "d1_batch" : "d1_first", kind: "d1", attributes: { "db.query.text": "SELECT ?", ...(batch > 1 ? { "db.operation.batch.size": batch } : {}) } });
const kv = (parent: ObservedSpan) => under(parent, { name: "kv_get", kind: "kv" });

/**
 * A call into a Durable Object as the runtime records it: the call, RPC
 * plumbing, the method that ran. Returns the call and the span storage and
 * binding calls made inside the object hang from.
 */
function objectCall(parent: ObservedSpan): { call: ObservedSpan; plumbing: ObservedSpan[]; inside: ObservedSpan } {
  const call = under(parent, { name: "durable_object_subrequest", kind: "do", attributes: { objectId: "o" } });
  const session = under(call, { name: "jsRpcSession", kind: "span" });
  const outer = under(session, { name: "jsRpcCall", kind: "span" });
  const method = under(outer, { name: "jsrpc", kind: "jsrpc", attributes: { "jsrpc.method": "ingest" } });
  const inside = under(method, { name: "jsRpcCall", kind: "span" });
  return { call, plumbing: [call, session, outer, method, inside], inside };
}

const repeat = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));

describe("auditPlatformLimits", () => {
  it("finds nothing in an ordinary run and reports how close it came", () => {
    const spans = repeat(20, (i) => {
      const r = request(`r${i}`, "/v1/orders", "POST");
      return [r, d1(r), d1(r), kv(r)];
    }).flat();
    const audit = auditPlatformLimits(spans);
    expect(audit.exceeded).toEqual([]);
    expect(audit.invocations).toBe(20);
    expect(audit.peaks).toEqual({ "d1-queries-per-invocation": 2, "kv-operations-per-invocation": 1, "subrequests-per-invocation": 3 });
  });

  it("catches a request that runs a query per row", () => {
    const report = request("report", "/v1/invoices/2026-11?format=ndjson");
    const ok = request("ok", "/v1/health");
    const audit = auditPlatformLimits([report, ...repeat(1500, () => d1(report)), ok, d1(ok)]);
    expect(audit.exceeded).toHaveLength(1);
    expect(audit.exceeded[0]).toMatchObject({
      limit: PLATFORM_LIMITS["d1-queries-per-invocation"],
      worst: 1500,
      occurrences: 1,
      where: "GET /v1/invoices/2026-11",
    });
  });

  it("allows exactly the limit", () => {
    const r = request("r", "/v1/export");
    expect(auditPlatformLimits([r, ...repeat(1000, () => d1(r))]).exceeded).toEqual([]);
    expect(auditPlatformLimits([r, ...repeat(1001, () => d1(r))]).exceeded).toHaveLength(1);
  });

  it("counts a batch as one query, as the limit does", () => {
    const r = request("r", "/v1/import", "POST");
    const audit = auditPlatformLimits([r, d1(r, 1500)]);
    expect(audit.exceeded).toEqual([]);
    expect(audit.peaks["d1-queries-per-invocation"]).toBe(1);
  });

  it("catches a KV read per item", () => {
    const r = request("r", "/v1/catalog");
    const audit = auditPlatformLimits([r, ...repeat(1200, () => kv(r))]);
    expect(audit.exceeded.map((f) => [f.limit.id, f.worst, f.where])).toEqual([["kv-operations-per-invocation", 1200, "GET /v1/catalog"]]);
  });

  it("gives a Durable Object its own budget, apart from the Worker that called it", () => {
    const r = request("r", "/v1/fanout");
    const calls = repeat(3, () => objectCall(r));
    const audit = auditPlatformLimits([r, ...calls.flatMap((c) => [...c.plumbing, ...repeat(600, () => d1(c.inside))])]);
    // 1,800 queries in the trace, 600 in any one invocation.
    expect(audit.exceeded).toEqual([]);
    expect(audit.peaks["d1-queries-per-invocation"]).toBe(600);
    // The Worker and three object calls. The RPC method inside a call is the same invocation as the call.
    expect(audit.invocations).toBe(4);
  });

  it("says which request an over-limit Durable Object call came from", () => {
    const r = request("r", "/v1/import", "POST");
    const { plumbing, inside } = objectCall(r);
    const audit = auditPlatformLimits([r, ...plumbing, ...repeat(1001, () => d1(inside))]);
    expect(audit.exceeded[0].where).toBe("a Durable Object request under POST /v1/import");
  });

  it("treats a Worker behind a service binding as its own invocation and one subrequest of the caller", () => {
    const r = request("r", "/v1/checkout", "POST");
    // Thirty calls to another Worker, each of which runs forty queries.
    const callees = repeat(30, () => under(r, { name: "POST", kind: "http", service: "billing" }));
    const audit = auditPlatformLimits([r, ...callees.flatMap((c) => [c, ...repeat(40, () => d1(c))])]);
    expect(audit.exceeded).toEqual([]);
    expect(audit.peaks["d1-queries-per-invocation"]).toBe(40);
    expect(audit.peaks["subrequests-per-invocation"]).toBe(40);
    expect(audit.invocations).toBe(31);
  });

  it("counts everything that leaves an invocation toward its subrequests", () => {
    const r = request("r", "/v1/sync", "POST");
    const spans = [
      r,
      ...repeat(4000, () => under(r, { name: "r2_get", kind: "r2" })),
      ...repeat(4000, () => under(r, { name: "fetch", kind: "fetch" })),
      ...repeat(2000, () => under(r, { name: "queue_send", kind: "queue" })),
      ...objectCall(r).plumbing,
    ];
    const audit = auditPlatformLimits(spans);
    expect(audit.exceeded.map((f) => [f.limit.id, f.worst])).toEqual([["subrequests-per-invocation", 10_001]]);
  });

  it("uses the subrequest limit the app configured, when it did", () => {
    const r = request("r", "/v1/crawl", "POST");
    const spans = [r, ...repeat(12_000, () => under(r, { name: "fetch", kind: "fetch" }))];
    expect(auditPlatformLimits(spans).exceeded).toHaveLength(1);
    expect(auditPlatformLimits(spans, { subrequestLimit: 50_000 }).exceeded).toEqual([]);
  });

  it("ranks by how far past the limit, and counts every invocation that went over", () => {
    const reports = repeat(3, (i) => {
      const r = request(`r${i}`, `/v1/report/${i}`);
      return [r, ...repeat(1100 + i * 1000, () => d1(r))];
    }).flat();
    const list = request("k", "/v1/list");
    const audit = auditPlatformLimits([...reports, list, ...repeat(1001, () => kv(list))]);
    expect(audit.exceeded.map((f) => f.limit.id)).toEqual(["d1-queries-per-invocation", "kv-operations-per-invocation"]);
    expect(audit.exceeded[0]).toMatchObject({ worst: 3100, occurrences: 3, where: "GET /v1/report/2" });
  });

  it("counts an alarm and a queue batch as invocations", () => {
    const alarm = span({ traceId: "a", name: "alarm", kind: "scheduled" });
    const batch = span({ traceId: "q", name: "queue", kind: "queue" });
    const audit = auditPlatformLimits([alarm, ...repeat(1200, () => d1(alarm)), batch, ...repeat(1300, () => kv(batch))]);
    expect(audit.exceeded.map((f) => [f.limit.id, f.where]).sort()).toEqual([
      ["d1-queries-per-invocation", "alarm"],
      ["kv-operations-per-invocation", "queue"],
    ]);
  });

  it("leaves a Workflows engine's own calls out", () => {
    const root = span({ traceId: "wf", name: "alarm", kind: "scheduled", service: "engine" });
    const audit = auditPlatformLimits([root, ...repeat(1200, () => d1(root))], { workflowServices: ["engine"] });
    expect(audit.exceeded).toEqual([]);
  });

  it("has nothing to say about a record that is whole", () => {
    const r = request("r", "/v1/orders");
    const { plumbing, inside } = objectCall(r);
    expect(auditPlatformLimits([r, ...plumbing, d1(inside)]).incomplete).toBeUndefined();
  });

  it("counts calls together when the invocation that made them was not recorded", () => {
    // What is left of an alarm that called 2,599 objects a batch at a time: the calls, and no alarm.
    const lost = span({ traceId: "sweep", name: "alarm", kind: "scheduled" });
    const calls = repeat(2599, () => objectCall(lost));
    const audit = auditPlatformLimits(calls.flatMap((c) => c.plumbing));
    expect(audit.peaks["subrequests-per-invocation"]).toBe(2599);
    expect(audit.incomplete).toEqual({ spans: 2599, parents: 1, traces: 1, mostInOneTrace: 2599, mostCalls: 2599 });
    expect(hasLargeGap(audit)).toBe(true);
    expect(audit.exceeded).toEqual([]);
    // The objects that were called are invocations; the caller is not counted as one, having no span.
    expect(audit.invocations).toBe(2599);
  });

  it("fails on a floor that is already past a limit, and says whose it is", () => {
    const lost = span({ traceId: "report" });
    const audit = auditPlatformLimits(repeat(1200, () => d1(lost)));
    expect(audit.exceeded).toHaveLength(1);
    expect(audit.exceeded[0]).toMatchObject({ worst: 1200, where: "an invocation whose own span was not recorded" });
    const check = limitsCheck(audit);
    expect(check.passed).toBe(false);
    expect(check.detail).toContain("1,200 D1 queries in one invocation in an invocation whose own span was not recorded");
    expect(check.detail).toContain("Also: 1,200 spans in 1 trace name a parent that is not in the record");
  });

  it("puts what hangs from one missing span in one count, however it hangs", () => {
    const lost = span({ traceId: "report" });
    const step = under(lost, { name: "build", kind: "span" });
    const other = under(lost, { name: "totals", kind: "span" });
    const audit = auditPlatformLimits([step, other, ...repeat(600, () => d1(step)), ...repeat(600, () => d1(other)), ...repeat(10, () => d1(lost))]);
    expect(audit.peaks["d1-queries-per-invocation"]).toBe(1210);
    expect(audit.incomplete).toMatchObject({ spans: 12, parents: 1, mostCalls: 1210 });
  });

  it("keeps two missing invocations apart", () => {
    const a = span({ traceId: "a" });
    const b = span({ traceId: "b" });
    const audit = auditPlatformLimits([...repeat(600, () => d1(a)), ...repeat(600, () => d1(b))]);
    expect(audit.exceeded).toEqual([]);
    expect(audit.incomplete).toMatchObject({ parents: 2, traces: 2, mostInOneTrace: 600, mostCalls: 600 });
    // What a kill leaves, a few spans in each trace it cut short, is not a large gap.
    expect(hasLargeGap(audit)).toBe(false);
    expect(hasLargeGap(auditPlatformLimits([request("r", "/v1/orders")]))).toBe(false);
  });

  it("gives an object its own budget when the call that reached it was lost", () => {
    // The method ran and was recorded; the call, and the caller, were not.
    const lost = span({ traceId: "sweep" });
    const methods = repeat(3, () => under(lost, { name: "jsrpc", kind: "jsrpc" }));
    const audit = auditPlatformLimits(methods.flatMap((m) => [m, ...repeat(400, () => d1(m))]));
    expect(audit.peaks["d1-queries-per-invocation"]).toBe(400);
    expect(audit.invocations).toBe(3);
    // Nothing recorded says the three were called by one invocation rather than three.
    expect(audit.incomplete).toMatchObject({ spans: 3, mostCalls: 0 });
  });

  it("leaves a Workflows engine out when its own span is missing too", () => {
    const lost = span({ traceId: "wf", service: "engine" });
    const audit = auditPlatformLimits(repeat(1200, () => under(lost, { service: "engine", name: "d1_first", kind: "d1" })), { workflowServices: ["engine"] });
    expect(audit.exceeded).toEqual([]);
    expect(audit.incomplete?.mostCalls).toBe(0);
  });

  it("cites a page for every limit", () => {
    for (const limit of Object.values(PLATFORM_LIMITS)) {
      expect(limit.source).toMatch(/^https:\/\/developers\.cloudflare\.com\//);
      expect(limit.limit).toBeGreaterThan(0);
    }
  });
});

describe("limitsCheck", () => {
  it("passes with how close the run came", () => {
    const r = request("r", "/v1/orders", "POST");
    const check = limitsCheck(auditPlatformLimits([r, ...repeat(12, () => d1(r)), kv(r)]));
    expect(check).toMatchObject({ id: LIMITS_CHECK_ID, category: "functional", passed: true });
    expect(check.detail).toBe(
      "Most in one invocation: 12 D1 queries (limit 1,000), 1 KV operations (limit 1,000), 13 subrequests (limit 10,000); 1 invocations",
    );
  });

  it("passes on a record with a gap, and says the counts are floors", () => {
    const lost = span({ traceId: "sweep", name: "alarm", kind: "scheduled" });
    const check = limitsCheck(auditPlatformLimits(repeat(2599, () => objectCall(lost).plumbing).flat()));
    expect(check.passed).toBe(true);
    expect(check.detail).toBe(
      "Most in one invocation: 0 D1 queries (limit 1,000), 0 KV operations (limit 1,000), 2,599 subrequests (limit 10,000); 2,599 invocations. " +
        "2,599 spans in 1 trace name a parent that is not in the record (lost by the runtime, or still running when it was read), " +
        "so the counts for those invocations are floors: at least 2,599 subrequests in one of them",
    );
  });

  it("fails with the count, where it happened, the limit and what production does about it", () => {
    const spans = repeat(2, (i) => {
      const r = request(`r${i}`, `/v1/invoices/2026-1${i}`);
      return [r, ...repeat(4000 + i, () => d1(r))];
    }).flat();
    const check = limitsCheck(auditPlatformLimits(spans));
    expect(check.passed).toBe(false);
    // A requirement, not evidence: it counts toward the verdict.
    expect(check.category).not.toBe("architecture");
    expect(check.detail).toContain("4,001 D1 queries in one invocation in GET /v1/invoices/2026-11 and 1 more; the limit is 1,000.");
    expect(check.detail).toContain("Further queries in the invocation fail.");
    expect(check.detail).toContain("The local runtime does not enforce this (https://developers.cloudflare.com/d1/platform/limits/)");
  });
});
