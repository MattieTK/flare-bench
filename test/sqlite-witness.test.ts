import { describe, expect, it } from "vitest";
import type { ObservedSpan } from "@flare-bench/core";
import { CHANGE_COUNTER_SQL, withoutIntrospection } from "../packages/core/src/span-ceiling.ts";
import { readLoneObjects, readSqliteChanges, SCHEMA_SQL } from "../packages/eval-harness/src/sqlite-witness.ts";

const API = "http://app.test/cdn-cgi/local/explorer/api";

interface FakeObject {
  changes: number;
  /** [type, table, sql] rows of sqlite_master. */
  schema: Array<[string, string, string | null]>;
}
interface FakeNamespace {
  id: string;
  use_sqlite: boolean;
  objects: Record<string, FakeObject>;
}

/** The explorer's Durable Object routes, as the runtime answers them. */
function fakeExplorer(namespaces: FakeNamespace[], pageSize = 1000) {
  const asked: string[] = [];
  const ok = (result: unknown, result_info: unknown = {}) => Response.json({ success: true, errors: [], messages: [], result, result_info });
  const fetchFake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.slice(new URL(API).pathname.length);
    if (path === "/workers/durable_objects/namespaces") {
      return ok(namespaces.map((n) => ({ id: n.id, name: n.id, class: "C", use_sqlite: n.use_sqlite })));
    }
    const objects = /^\/workers\/durable_objects\/namespaces\/([^/]+)\/objects$/.exec(path);
    if (objects) {
      const ids = Object.keys(namespaces.find((n) => n.id === objects[1])!.objects);
      const from = Number(url.searchParams.get("cursor") || 0);
      // The route's own validation: a page of fewer than ten is refused.
      const limit = Number(url.searchParams.get("limit") || pageSize);
      if (limit < 10 || limit > 10_000) return Response.json({ success: false, errors: [{ message: "limit" }] }, { status: 400 });
      const size = Math.min(pageSize, limit);
      const page = ids.slice(from, from + size);
      return ok(page.map((id) => ({ id, hasStoredData: true })), { count: page.length, cursor: from + size < ids.length ? String(from + size) : "" });
    }
    const query = /^\/workers\/durable_objects\/namespaces\/([^/]+)\/query$/.exec(path);
    if (query) {
      const body = JSON.parse(String(init?.body)) as { durable_object_id: string; queries: Array<{ sql: string }> };
      const object = namespaces.find((n) => n.id === query[1])!.objects[body.durable_object_id];
      asked.push(body.durable_object_id);
      expect(body.queries.map((q) => q.sql)).toEqual([CHANGE_COUNTER_SQL, SCHEMA_SQL]);
      return ok([
        { columns: ["flare_bench_row_changes"], rows: [[object.changes]] },
        { columns: ["flare_bench_type", "flare_bench_table", "flare_bench_sql"], rows: object.schema },
      ]);
    }
    return Response.json({ success: false, errors: [{ message: "no route" }] }, { status: 404 });
  }) as typeof fetch;
  return { fetch: fetchFake, asked };
}

const METER: FakeObject = {
  changes: 15_000,
  schema: [
    ["table", "batches", "CREATE TABLE batches (id TEXT PRIMARY KEY, body TEXT)"],
    ["index", "batches", null],
    ["table", "totals", "CREATE TABLE totals (period TEXT, customer TEXT, units INTEGER, PRIMARY KEY (period, customer)) WITHOUT ROWID"],
    ["table", "flags", "CREATE TABLE flags (customer TEXT PRIMARY KEY, over INTEGER)"],
    ["index", "flags", null],
    ["index", "flags", "CREATE INDEX flags_over ON flags (customer) WHERE over = 1"],
  ],
};

describe("readSqliteChanges", () => {
  it("reads the change count and the full indexes of each table", async () => {
    const explorer = fakeExplorer([{ id: "app-Meter", use_sqlite: true, objects: { a: METER } }]);
    expect(await readSqliteChanges(API, { fetch: explorer.fetch })).toEqual({
      rowChanges: 15_000,
      objects: 1,
      complete: true,
      // The partial index on flags is not counted: only some rows have an entry in it.
      indexes: { batches: 1, totals: 0, flags: 1 },
    });
  });

  it("sums over every object of every SQLite namespace, and leaves key-value namespaces alone", async () => {
    const small: FakeObject = { changes: 7, schema: [["table", "batches", "CREATE TABLE batches (id TEXT)"]] };
    const explorer = fakeExplorer([
      { id: "app-Meter", use_sqlite: true, objects: { a: METER, b: small } },
      { id: "app-Legacy", use_sqlite: false, objects: { z: { changes: 999, schema: [] } } },
      { id: "app-Room", use_sqlite: true, objects: { c: small } },
    ]);
    const changes = await readSqliteChanges(API, { fetch: explorer.fetch });
    expect(changes).toMatchObject({ rowChanges: 15_014, objects: 3, complete: true });
    // One object has `batches` without its index, so an insert there may be a single row: the fewest wins.
    expect(changes?.indexes?.batches).toBe(0);
    expect(explorer.asked.sort()).toEqual(["a", "b", "c"]);
  });

  it("follows the listing's cursor", async () => {
    const objects = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`o${i}`, { changes: 2, schema: [] } satisfies FakeObject]));
    const explorer = fakeExplorer([{ id: "app-Room", use_sqlite: true, objects }], 10);
    expect(await readSqliteChanges(API, { fetch: explorer.fetch })).toMatchObject({ rowChanges: 50, objects: 25, complete: true });
  });

  it("stops at the limit and says the sum is partial", async () => {
    const objects = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`o${i}`, { changes: 2, schema: [] } satisfies FakeObject]));
    const explorer = fakeExplorer([{ id: "app-Room", use_sqlite: true, objects }]);
    expect(await readSqliteChanges(API, { fetch: explorer.fetch, maxObjects: 10 })).toMatchObject({ rowChanges: 20, objects: 10, complete: false });
  });

  it("is zero and complete for an app with no Durable Objects", async () => {
    expect(await readSqliteChanges(API, { fetch: fakeExplorer([]).fetch })).toEqual({ rowChanges: 0, objects: 0, complete: true, indexes: {} });
  });

  it("is null when the explorer cannot be asked", async () => {
    const down = (async () => new Response("nope", { status: 502 })) as typeof fetch;
    expect(await readSqliteChanges(API, { fetch: down })).toBeNull();
  });
});

describe("withoutIntrospection", () => {
  let n = 0;
  const span = (set: Partial<ObservedSpan>): ObservedSpan => ({
    traceId: "t", spanId: `s${n++}`, parentId: null, service: "app", name: "GET", kind: "http",
    startMs: 0, durationMs: 1, outcome: "ok", attributes: null, ...set,
  });

  it("removes the explorer's own calls and what they set off, and nothing else", () => {
    const request = span({ traceId: "r" });
    const write = span({ traceId: "r", parentId: request.spanId, name: "durable_object_storage_exec", kind: "do", attributes: { "db.query.text": "INSERT INTO t VALUES (1)" } });
    const ask = span({ traceId: "x", name: "jsrpc", kind: "jsrpc", attributes: { "jsrpc.method": "__miniflare_introspectSqlite" } });
    const question = span({ traceId: "x", parentId: ask.spanId, name: "durable_object_storage_exec", kind: "do", attributes: { "db.query.text": CHANGE_COUNTER_SQL } });
    // The object had been evicted: its constructor replayed a log to answer.
    const replay = span({ traceId: "x", parentId: ask.spanId, name: "durable_object_storage_exec", kind: "do", attributes: { "db.query.text": "SELECT * FROM log" } });
    const name = span({ traceId: "y", name: "jsrpc", kind: "jsrpc", attributes: { "jsrpc.method": "__miniflare_getDOName" } });
    // The app's own RPC entrypoint, called from outside, is the app's.
    const own = span({ traceId: "z", name: "jsrpc", kind: "jsrpc", attributes: { "jsrpc.method": "ingest" } });

    expect(withoutIntrospection([request, write, ask, question, replay, name, own])).toEqual([request, write, own]);
  });

  it("returns the same array when there is nothing to remove", () => {
    const spans = [span({ traceId: "r" })];
    expect(withoutIntrospection(spans)).toBe(spans);
  });
});

describe("readLoneObjects", () => {
  const some = (n: number): Record<string, FakeObject> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`object-${n}-${i}`, { changes: 0, schema: [] }]));

  it("lists the object of every class that has exactly one, whatever its storage", () => {
    const explorer = fakeExplorer([
      { id: "ledger", use_sqlite: true, objects: { "the-ledger": { changes: 0, schema: [] } } },
      { id: "accounts", use_sqlite: true, objects: some(2000) },
      { id: "pair", use_sqlite: true, objects: some(2) },
      { id: "eleven", use_sqlite: true, objects: some(11) },
      { id: "old-kv", use_sqlite: false, objects: { "the-counter": { changes: 0, schema: [] } } },
      { id: "unused", use_sqlite: true, objects: {} },
    ]);
    return expect(readLoneObjects(API, { fetch: explorer.fetch })).resolves.toEqual(["the-ledger", "the-counter"]);
  });

  it("runs no query in any object", async () => {
    const explorer = fakeExplorer([{ id: "ledger", use_sqlite: true, objects: { "the-ledger": { changes: 0, schema: [] } } }]);
    await readLoneObjects(API, { fetch: explorer.fetch });
    expect(explorer.asked).toEqual([]);
  });

  it("is empty when the explorer cannot be asked", async () => {
    const down = (async () => new Response("nope", { status: 502 })) as typeof fetch;
    expect(await readLoneObjects(API, { fetch: down })).toEqual([]);
  });
});
