import { describe, expect, it } from "vitest";
import type { ObservedSpan } from "@flare-bench/core";
import {
  findCeilingInvocations,
  RECOVERED_SQL,
  recordedStorageRows,
  recoverDroppedWrites,
  SPAN_EVENT_BUDGET_BYTES,
  SPAN_EVENT_OVERHEAD_BYTES,
  tableRowsAtMost,
} from "../packages/core/src/span-ceiling.ts";

let nextId = 0;
const span = (set: Partial<ObservedSpan>): ObservedSpan => ({
  traceId: "t",
  spanId: `s${nextId++}`,
  parentId: null,
  service: "app",
  name: "POST",
  kind: "http",
  startMs: 0,
  durationMs: 1,
  outcome: "ok",
  attributes: null,
  ...set,
});

const UPSERT = "INSERT INTO totals (period, customer, units) VALUES (?, ?, ?) ON CONFLICT (period, customer) DO UPDATE SET units = excluded.units";

/** One request to a Durable Object that runs `statements` single-row writes over `ms` milliseconds of a `totalMs` call. */
function objectRequest(traceId: string, startMs: number, statements: number, sql = UPSERT, ms = 10, totalMs = 25): ObservedSpan[] {
  const root = span({ traceId, startMs, durationMs: totalMs + 2 });
  const call = span({ traceId, startMs, durationMs: totalMs, parentId: root.spanId, name: "durable_object_subrequest", kind: "do", attributes: { objectId: "o" } });
  const rpc = span({ traceId, startMs, durationMs: totalMs, parentId: call.spanId, name: "jsRpcSession", kind: "span" });
  const execs = Array.from({ length: statements }, (_, i) =>
    span({
      traceId,
      parentId: rpc.spanId,
      startMs: startMs + Math.floor((i * ms) / Math.max(1, statements)),
      durationMs: 0,
      name: "durable_object_storage_exec",
      kind: "do",
      attributes: { "db.query.text": sql, "cloudflare.durable_object.response.rows_written": 1 },
    }),
  );
  return [root, call, rpc, ...execs];
}

/** How many statements of this text the runtime keeps from one synchronous loop. */
const kept = (sql: string) => Math.floor(SPAN_EVENT_BUDGET_BYTES / (SPAN_EVENT_OVERHEAD_BYTES + sql.length));

describe("the size of the buffer", () => {
  it("matches what the runtime was measured keeping", () => {
    // Statement length -> statements recorded from a loop of 12,000 (workerd 1.20261203.1).
    for (const [length, recorded] of [[46, 3829], [251, 3227], [1051, 2001], [4051, 828]] as const) {
      const predicted = SPAN_EVENT_BUDGET_BYTES / (SPAN_EVENT_OVERHEAD_BYTES + length);
      expect(Math.abs(predicted - recorded) / recorded).toBeLessThan(0.02);
    }
  });
});

describe("findCeilingInvocations", () => {
  it("finds the invocation whose record stops at the buffer's size", () => {
    const spans = [...objectRequest("small", 0, 400), ...objectRequest("fold", 100, kept(UPSERT)), ...objectRequest("usual", 200, 3)];
    const found = findCeilingInvocations(spans);
    expect(found).toHaveLength(1);
    expect(found[0].invocation.name).toBe("durable_object_subrequest");
    expect(found[0].invocation.traceId).toBe("fold");
    expect(found[0].spans).toBe(kept(UPSERT));
  });

  it("takes the length of the statements into account", () => {
    const long = `${UPSERT} /*${"p".repeat(4000)}*/`;
    expect(findCeilingInvocations(objectRequest("a", 0, kept(long), long))).toHaveLength(1);
    // The same number of short statements is nowhere near it.
    expect(findCeilingInvocations(objectRequest("b", 0, kept(long)))).toHaveLength(0);
  });

  it("treats an alarm as its own invocation", () => {
    const root = span({ traceId: "alarm", name: "alarm", kind: "scheduled", durationMs: 40 });
    const execs = Array.from({ length: kept(UPSERT) }, () =>
      span({ traceId: "alarm", parentId: root.spanId, name: "durable_object_storage_exec", kind: "do", attributes: { "db.query.text": UPSERT, "cloudflare.durable_object.response.rows_written": 1 } }),
    );
    expect(findCeilingInvocations([root, ...execs])[0].invocation).toBe(root);
  });
});

describe("recoverDroppedWrites", () => {
  const fold = () => objectRequest("fold", 1000, kept(UPSERT));
  const traffic = () => Array.from({ length: 50 }, (_, i) => objectRequest(`r${i}`, i * 10, 2)).flat();

  it("leaves a run with no ceiling invocation exactly as it was", () => {
    const spans = traffic();
    const out = recoverDroppedWrites(spans, { rowChanges: 101, objects: 1, complete: true });
    expect(out.spans).toBe(spans);
    expect(out.report).toEqual({ invocations: 0, recoveredRows: 0, checked: true, sqliteRows: 101, recordedRowsAtMost: 100, warnings: [] });
  });

  it("adds nothing without a ceiling invocation, and says so when the counts are far apart", () => {
    // Forty puts of 25 keys each: forty spans, a thousand rows.
    const root = span({ traceId: "kv" });
    const puts = Array.from({ length: 40 }, () => span({ traceId: "kv", parentId: root.spanId, name: "durable_object_storage_put", kind: "do" }));
    const spans = [root, ...puts];
    const out = recoverDroppedWrites(spans, { rowChanges: 1000, objects: 1, complete: true });
    expect(out.spans).toBe(spans);
    expect(out.report.recoveredRows).toBe(0);
    expect(out.report.warnings[0]).toContain("under-counted by 960");
    expect(out.report.warnings[0]).toContain("40 storage.put or storage.delete calls");
  });

  it("adds the rows SQLite changed and no span accounts for to the invocation that reached the ceiling", () => {
    const spans = [...traffic(), ...fold()];
    const recorded = recordedStorageRows(spans);
    expect(recorded).toBe(100 + kept(UPSERT));
    // The fold really wrote 10,000 rows.
    const out = recoverDroppedWrites(spans, { rowChanges: 100 + 10_000, objects: 1, complete: true });
    const dropped = 10_000 - kept(UPSERT);
    expect(out.report).toMatchObject({ invocations: 1, recoveredRows: dropped, checked: true });
    expect(out.report.warnings[0]).toContain(`the other ${dropped} were added`);
    const added = out.spans.filter((s) => s.attributes?.["db.query.text"] === RECOVERED_SQL);
    expect(added).toHaveLength(1);
    expect(added[0].attributes?.["cloudflare.durable_object.response.rows_written"]).toBe(dropped);
    // In the same trace, under the same parent, at the point the record stops.
    expect(added[0].traceId).toBe("fold");
    expect(added[0].startMs).toBeGreaterThanOrEqual(1000);
    expect(recordedStorageRows(out.spans)).toBe(100 + 10_000);
  });

  it("shares the rows between several, by how long each ran on after its record stops", () => {
    // The second ran three times as long past its last recorded statement.
    const a = objectRequest("a", 0, kept(UPSERT), UPSERT, 10, 20);
    const b = objectRequest("b", 500, kept(UPSERT), UPSERT, 10, 40);
    const out = recoverDroppedWrites([...a, ...b], { rowChanges: 2 * kept(UPSERT) + 4000, objects: 1, complete: true });
    const added = out.spans.filter((s) => s.attributes?.["db.query.text"] === RECOVERED_SQL);
    const rows = added.map((s) => Number(s.attributes?.["cloudflare.durable_object.response.rows_written"]));
    expect(rows[0] + rows[1]).toBe(4000);
    expect(rows[1] / rows[0]).toBeGreaterThan(2.5);
    expect(rows[1] / rows[0]).toBeLessThan(3.5);
  });

  it("adds nothing when SQLite's count does not exceed the spans', and says what that leaves open", () => {
    const spans = fold();
    const out = recoverDroppedWrites(spans, { rowChanges: kept(UPSERT) + 10, objects: 1, complete: true });
    expect(out.spans).toBe(spans);
    expect(out.report.recoveredRows).toBe(0);
    expect(out.report.warnings[0]).toContain("so nothing was added");
  });

  it("says the count is a lower bound when SQLite could not be asked", () => {
    const none = recoverDroppedWrites(fold(), null);
    expect(none.report).toMatchObject({ invocations: 1, recoveredRows: 0, checked: false });
    expect(none.report.warnings[0]).toContain("lower bound");
    const partial = recoverDroppedWrites(fold(), { rowChanges: 1, objects: 900, complete: false });
    expect(partial.report.checked).toBe(false);
    expect(partial.report.warnings[0]).toContain("900 objects");
  });

  it("is not fooled by index entries elsewhere in the run", () => {
    // Every request inserts one log row with a unique index: two rows billed, one changed.
    const LOG = "INSERT INTO batches (id, body) VALUES (?, ?)";
    const requests = Array.from({ length: 5000 }, (_, i) => {
      const spans = objectRequest(`r${i}`, i, 1, LOG);
      spans[spans.length - 1].attributes!["cloudflare.durable_object.response.rows_written"] = 2;
      return spans;
    }).flat();
    const spans = [...requests, ...fold()];
    // 5,000 log rows and a fold that really wrote 10,000.
    const out = recoverDroppedWrites(spans, { rowChanges: 15_000, objects: 1, complete: true, indexes: { batches: 1 } });
    // Compared in billed rows, the 5,000 index entries would have hidden most of what was dropped.
    expect(out.report.recoveredRows).toBe(10_000 - kept(UPSERT));
    expect(out.report.recordedRowsAtMost).toBe(5000 + kept(UPSERT));
  });
});

describe("tableRowsAtMost", () => {
  const exec = (sql: string, written: number) =>
    span({ name: "durable_object_storage_exec", kind: "do", attributes: { "db.query.text": sql, "cloudflare.durable_object.response.rows_written": written } });
  const indexes = { u: 2, v: 0 };

  // Each row is a statement the probe ran: rows written as the runtime reported them, and what total_changes() went up by.
  it.each([
    ["CREATE TABLE u (k TEXT PRIMARY KEY, a INTEGER NOT NULL, b TEXT)", 3, 0],
    ["CREATE INDEX u_a ON u (a)", 1, 0],
    ["INSERT INTO u (k, a, b) VALUES ('x', 1, NULL)", 3, 1],
    ["INSERT INTO u (k, a, b) VALUES ('y', 1, 'q')", 4, 1],
    ["INSERT INTO u (k, a) VALUES ('x', 5) ON CONFLICT (k) DO UPDATE SET a = excluded.a", 2, 1],
    ["INSERT INTO u (k, a) VALUES ('new', 5) ON CONFLICT (k) DO UPDATE SET a = excluded.a", 3, 1],
    ["INSERT OR IGNORE INTO u (k, a) VALUES ('x', 9)", 0, 0],
    ["INSERT OR REPLACE INTO u (k, a) VALUES ('x', 9)", 3, 1],
    ["DELETE FROM u WHERE k IN ('p', 'y')", 2, 2],
    ["DELETE FROM u", 4, 4],
    ["INSERT INTO v (a) SELECT value FROM json_each('[1,2,3,4]')", 4, 4],
    ["  -- note\n  /* and */ INSERT INTO \"u\" (k, a) VALUES ('(,)', 1)", 3, 1],
  ])("%s", (sql, written, changed) => {
    expect(tableRowsAtMost(exec(sql, written), indexes)).toBe(changed);
  });

  // Where the exact number cannot be read off the span, the answer is never less than what SQLite counts.
  it.each([
    // Three rows, one of which also has an entry in the partial index: 10 written.
    ["INSERT INTO u (k, a, b) VALUES ('p', 1, NULL), ('q', 2, NULL), ('r', 3, 'z')", 10, 3, 4],
    ["UPDATE u SET a = a + 1", 12, 6, 12],
    ["UPDATE u SET b = 'same' WHERE k = 'p'", 2, 1, 2],
  ])("%s: at least what changed", (sql, written, changed, expected) => {
    const rows = tableRowsAtMost(exec(sql, written), indexes);
    expect(rows).toBe(expected);
    expect(rows).toBeGreaterThanOrEqual(changed);
  });

  it("counts a put, a delete, an alarm being set and an alarm firing as one row each", () => {
    for (const name of ["durable_object_storage_put", "durable_object_storage_delete", "durable_object_storage_setAlarm", "durable_object_storage_deleteAlarm"]) {
      expect(tableRowsAtMost(span({ name, kind: "do" }))).toBe(1);
    }
    expect(tableRowsAtMost(span({ name: "alarm", kind: "scheduled" }))).toBe(1);
    expect(tableRowsAtMost(span({ name: "durable_object_storage_get", kind: "do" }))).toBe(0);
    // The key-value interface that returns no promise writes the same rows.
    expect(tableRowsAtMost(span({ name: "durable_object_storage_kv_put", kind: "do" }))).toBe(1);
    expect(tableRowsAtMost(span({ name: "durable_object_storage_kv_delete", kind: "do" }))).toBe(1);
    expect(tableRowsAtMost(span({ name: "durable_object_storage_kv_get", kind: "do" }))).toBe(0);
    expect(tableRowsAtMost(span({ name: "GET", kind: "http" }))).toBe(0);
  });

  it("without the table's indexes, treats every written row as a table row", () => {
    expect(tableRowsAtMost(exec("INSERT INTO t (a) SELECT value FROM json_each(?)", 40))).toBe(40);
    expect(tableRowsAtMost(exec("INSERT INTO t (a) SELECT value FROM json_each(?)", 40), { t: 1 })).toBe(20);
  });
});
