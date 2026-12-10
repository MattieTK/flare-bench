/**
 * The meter's ceiling.
 *
 * The local runtime hands span events to the observability store when an
 * invocation yields to the event loop. Between yields it buffers them, and
 * the buffer is finite: past about 4 MB of events, the rest of that stretch
 * is dropped without a marker. Measured on workerd 1.20261203.1, one
 * synchronous loop of Durable Object `sql.exec` calls records the first
 * 3,829 statements of 46 characters, 2,001 of 1,051 characters, or 828 of
 * 4,051, however many there were. The same loop with an `await` every hundred
 * statements records all of them.
 *
 * Only synchronous APIs can run that long without yielding, which in practice
 * means Durable Object storage: a totals table rewritten in one
 * `transactionSync`, a log replayed in a constructor. Those are also the
 * largest writes an app makes, so a bill that silently loses them is wrong
 * where it matters most.
 *
 * Two things are done about it. An invocation whose recorded events come to
 * about the size of the buffer is reported as having reached the ceiling.
 * And SQLite is asked directly: every Durable Object's connection keeps a
 * count of the rows it has changed (`total_changes()`), which the harness
 * reads through the Local Explorer. Rows that SQLite changed and no span
 * accounts for were dropped, and they are put back on the invocations that
 * reached the ceiling.
 *
 * The two counts are in different units. `total_changes()` counts table
 * rows; a span's rows written is what is billed, which also counts an entry
 * in every index an insert or update touches, and the rows of a schema
 * change. Measured, statement by statement (workerd 1.20261203.1; table `u`
 * has a text primary key, an index and a partial index):
 *
 *   statement                                   rows written   total_changes
 *   CREATE TABLE / CREATE INDEX                       3 / 1          0
 *   INSERT one row                                    3 or 4         1
 *   INSERT three rows                                 10             3
 *   INSERT … ON CONFLICT DO UPDATE, row exists        2              1
 *   INSERT OR IGNORE, row exists                      0              0
 *   UPDATE six rows, indexed column                   12             6
 *   DELETE n rows                                     n              n
 *   storage.put of five keys (one span)               counted as 1   5
 *   setAlarm, deleteAlarm, an alarm firing            1, 1, none     1 each
 *
 * So each recorded span is first converted to the most table rows it can
 * stand for (`tableRowsAtMost`), using the indexes each table has, and only
 * what SQLite changed beyond that total is treated as dropped. Dropped rows
 * are added back as one billed row each.
 *
 * That makes the correction a floor: index entries written by the dropped
 * statements are not in it, and the count restarts when an object is
 * evicted. Neither can make it too large. One thing can: `storage.put` with
 * several keys is one span and several rows, which the meter has always
 * counted as one. In a run that also has an invocation at the ceiling, those
 * rows are added to that invocation; they were written, though not by it.
 */

import type { ObservedSpan } from "./usage-spans.ts";

/** Bytes of span events one invocation can emit between yields before the runtime drops the rest. */
export const SPAN_EVENT_BUDGET_BYTES = 4_200_000;
/** Bytes one storage span costs against that budget, before its SQL text. */
export const SPAN_EVENT_OVERHEAD_BYTES = 1_054;
/** An invocation this close to the budget is treated as having reached it. */
export const CEILING_FRACTION = 0.9;

/** The SQL the harness runs to read a Durable Object's change counter. Kept out of usage. */
export const CHANGE_COUNTER_SQL = "SELECT total_changes() AS flare_bench_row_changes";

/** What SQLite says the app's Durable Objects wrote, summed over every object. */
export interface SqliteChanges {
  /** Rows changed since each object's connection opened. */
  rowChanges: number;
  objects: number;
  /** False when there were too many objects to ask, so the sum is partial. */
  complete: boolean;
  /**
   * Indexes every row of a table has an entry in (partial indexes left out),
   * by table name in lower case. With several objects, the fewest any has.
   */
  indexes?: Record<string, number>;
}

export interface CeilingInvocation {
  /** The invocation span: a Durable Object request, an alarm, a Worker request. */
  invocation: ObservedSpan;
  /** Storage spans recorded for it. */
  spans: number;
  estimatedBytes: number;
  /** The last storage span recorded: where the record stops. */
  last: ObservedSpan;
}

export interface CeilingReport {
  /** Invocations whose recorded events reached the buffer's size. */
  invocations: number;
  /** Rows SQLite changed that no span accounts for, added back to those invocations. */
  recoveredRows: number;
  /** Whether SQLite's count was available to check against. */
  checked: boolean;
  /** Table rows SQLite says changed, and the most the recorded spans can stand for. Present when checked. */
  sqliteRows?: number;
  recordedRowsAtMost?: number;
  warnings: string[];
}

const attrStr = (s: ObservedSpan, key: string): string => {
  const v = s.attributes?.[key];
  return typeof v === "string" ? v : "";
};
const attrNum = (s: ObservedSpan, key: string): number => {
  const v = Number(s.attributes?.[key]);
  return Number.isFinite(v) ? v : 0;
};

const isStorageSpan = (s: ObservedSpan) => s.name.startsWith("durable_object_storage_");

/**
 * The storage operation a span records (`exec`, `get`, `put`, `setAlarm`…),
 * or null for a span that is not one.
 *
 * An object with SQLite storage has two key-value interfaces over the same
 * hidden table: `ctx.storage.get/put/delete/list`, which return promises,
 * and `ctx.storage.kv.get/put/delete/list`, which do not. The runtime names
 * the second kind's spans `durable_object_storage_kv_get` and so on
 * (workerd 1.20261203.1: `kv_get` and `kv_put` seen). Both are billed as
 * rows read and written, so both come out of here as the same operation.
 */
export function storageOp(name: string): string | null {
  if (!name.startsWith("durable_object_storage_")) return null;
  const op = name.slice("durable_object_storage_".length);
  return op.startsWith("kv_") ? op.slice(3) : op;
}

/**
 * The invocation each Durable Object storage span ran in: the nearest
 * Durable Object request above it, or the root of its trace (an alarm).
 */
function storageByInvocation(spans: ObservedSpan[]): Map<string, { invocation: ObservedSpan; storage: ObservedSpan[] }> {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const memo = new Map<string, ObservedSpan | null>();
  const ownerOf = (span: ObservedSpan): ObservedSpan | null => {
    const path: string[] = [];
    let cur: ObservedSpan | undefined = span.parentId ? byId.get(span.parentId) : undefined;
    let owner: ObservedSpan | null = null;
    for (let depth = 0; cur && depth < 64; depth++) {
      const known = memo.get(cur.spanId);
      if (known !== undefined) {
        owner = known;
        break;
      }
      path.push(cur.spanId);
      if (cur.name === "durable_object_subrequest" || cur.parentId === null || !byId.has(cur.parentId)) {
        owner = cur;
        break;
      }
      cur = byId.get(cur.parentId);
    }
    for (const id of path) memo.set(id, owner);
    return owner;
  };
  const out = new Map<string, { invocation: ObservedSpan; storage: ObservedSpan[] }>();
  for (const s of spans) {
    if (!isStorageSpan(s)) continue;
    const invocation = ownerOf(s);
    if (!invocation) continue;
    let entry = out.get(invocation.spanId);
    if (!entry) out.set(invocation.spanId, (entry = { invocation, storage: [] }));
    entry.storage.push(s);
  }
  return out;
}

/** Invocations that recorded about as many storage events as the runtime keeps between yields. */
export function findCeilingInvocations(spans: ObservedSpan[]): CeilingInvocation[] {
  const found: CeilingInvocation[] = [];
  for (const { invocation, storage } of storageByInvocation(spans).values()) {
    // Far too few to matter, whatever their size: skip the arithmetic.
    if (storage.length < 200) continue;
    let bytes = 0;
    let last = storage[0];
    for (const s of storage) {
      bytes += SPAN_EVENT_OVERHEAD_BYTES + attrStr(s, "db.query.text").length;
      if (s.startMs >= last.startMs) last = s;
    }
    if (bytes >= SPAN_EVENT_BUDGET_BYTES * CEILING_FRACTION) {
      found.push({ invocation, spans: storage.length, estimatedBytes: bytes, last });
    }
  }
  return found.sort((a, b) => a.invocation.startMs - b.invocation.startMs);
}

/** SQL with leading whitespace and comments removed. */
function stripLead(sql: string): string {
  let rest = sql;
  for (;;) {
    rest = rest.trimStart();
    if (rest.startsWith("--")) {
      const nl = rest.indexOf("\n");
      rest = nl === -1 ? "" : rest.slice(nl + 1);
    } else if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/");
      rest = end === -1 ? "" : rest.slice(end + 2);
    } else return rest;
  }
}

/** True when the statement's VALUES clause holds exactly one row. */
function insertsOneRow(sql: string): boolean {
  const values = /\bVALUES\s*\(/i.exec(sql);
  if (!values) return false;
  let depth = 0;
  let i = values.index + values[0].length - 1;
  for (; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      for (i++; i < sql.length; i++) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) i++;
          else break;
        }
      }
    } else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) break;
  }
  // What follows the first row: another row, or the rest of the statement.
  return depth === 0 && !sql.slice(i + 1).trimStart().startsWith(",");
}

const INSERT_TARGET = /^(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO\s+(?:\w+\.)?["`[]?(\w+)/i;

/**
 * The most table rows one recorded storage span can stand for, in the unit
 * `total_changes()` counts. See the table at the top of this file.
 */
export function tableRowsAtMost(span: ObservedSpan, indexes: Record<string, number> = {}): number {
  if (span.name === "alarm") return 1; // firing clears the stored alarm time
  if (!isStorageSpan(span)) return 0;
  const op = storageOp(span.name);
  if (op === "put" || op === "delete" || op === "setAlarm" || op === "deleteAlarm") return 1;
  if (op !== "exec") return 0;

  const written = attrNum(span, "cloudflare.durable_object.response.rows_written");
  if (written <= 0) return 0;
  const sql = stripLead(attrStr(span, "db.query.text"));
  // Schema changes write rows SQLite does not count as changed.
  if (/^(CREATE|DROP|ALTER|PRAGMA|VACUUM|REINDEX|ANALYZE)\b/i.test(sql) && !/^CREATE\s+(TEMP\w*\s+)?TABLE\b[\s\S]*\bAS\s+SELECT\b/i.test(sql)) return 0;
  const insert = INSERT_TARGET.exec(sql);
  if (!insert) return written; // UPDATE, DELETE, anything unrecognised
  if (insertsOneRow(sql)) return 1;
  // An upsert writes the row and only the index entries the update touches.
  if (/\bON\s+CONFLICT\b[\s\S]*\bDO\s+UPDATE\b/i.test(sql)) return written;
  // A plain insert writes each row and one entry in every full index.
  return Math.ceil(written / (1 + (indexes[insert[1].toLowerCase()] ?? 0)));
}

/** The most table rows the recorded spans can stand for, the runtime's own writes included. */
export function recordedStorageRows(spans: ObservedSpan[], indexes: Record<string, number> = {}): number {
  let rows = 0;
  for (const s of spans) rows += tableRowsAtMost(s, indexes);
  return rows;
}

/** The marker on a span that stands for dropped writes. */
export const RECOVERED_SQL = "-- rows SQLite changed that the runtime recorded no span for";

/**
 * Puts back what the runtime dropped, as far as SQLite's own count shows it.
 *
 * Returns the spans to meter: the ones given, plus one span per ceiling
 * invocation carrying its share of the rows that were changed and not
 * recorded. Each is placed where the record of that invocation stops, so it
 * lands in the same phase, or the same scheduled run, as the work it stands
 * for.
 */
export function recoverDroppedWrites(
  spans: ObservedSpan[],
  sqlite: SqliteChanges | null,
): { spans: ObservedSpan[]; report: CeilingReport } {
  const ceiling = findCeilingInvocations(spans);
  const report: CeilingReport = { invocations: ceiling.length, recoveredRows: 0, checked: sqlite?.complete === true, warnings: [] };
  if (ceiling.length === 0) {
    // Nothing reached the ceiling, so nothing is added. A large difference is
    // still worth saying: it is what multi-key puts look like.
    if (sqlite?.complete) {
      const recorded = recordedStorageRows(spans, sqlite.indexes);
      report.sqliteRows = sqlite.rowChanges;
      report.recordedRowsAtMost = recorded;
      const unexplained = sqlite.rowChanges - recorded;
      if (unexplained >= Math.max(50, recorded * 0.05)) {
        const puts = spans.filter((s) => storageOp(s.name) === "put" || storageOp(s.name) === "delete").length;
        report.warnings.push(
          `SQLite changed ${sqlite.rowChanges} rows in the app's Durable Objects and the spans account for at most ${recorded}. No invocation reached the size at which the runtime drops spans${puts > 0 ? `; ${puts} storage.put or storage.delete calls are counted as one row each, and a call with several keys writes several` : ""}. Row writes may be under-counted by ${unexplained}.`,
        );
      }
    }
    return { spans, report };
  }

  const plural = ceiling.length === 1 ? "invocation" : "invocations";
  if (!sqlite || !sqlite.complete) {
    report.warnings.push(
      `${ceiling.length} ${plural} recorded as many storage operations as the runtime keeps between yields (${ceiling.map((c) => c.spans).join(", ")}). Anything they did after that is not counted, and SQLite's own count was not available to check${sqlite ? ` (${sqlite.objects} objects is more than the harness asks)` : ""}. Row writes are a lower bound.`,
    );
    return { spans, report };
  }

  const recorded = recordedStorageRows(spans, sqlite.indexes);
  report.sqliteRows = sqlite.rowChanges;
  report.recordedRowsAtMost = recorded;
  const shortfall = sqlite.rowChanges - recorded;
  // Small differences are bookkeeping: the two counts do not treat the
  // runtime's own tables identically.
  if (shortfall < Math.max(50, recorded * 0.01)) {
    report.warnings.push(
      `${ceiling.length} ${plural} recorded as many storage operations as the runtime keeps between yields (${ceiling.map((c) => c.spans).join(", ")}). SQLite's count of changed rows (${sqlite.rowChanges}) does not exceed the most the spans can account for (${recorded}), so nothing was added; multi-row updates of indexed columns could still hide dropped writes.`,
    );
    return { spans, report };
  }

  // Shared in proportion to how long each invocation ran on after its record stops.
  const weights = ceiling.map((c) =>
    Math.max(1, c.invocation.startMs + c.invocation.durationMs - (c.last.startMs + c.last.durationMs)),
  );
  const totalWeight = weights.reduce((s, w) => s + w, 0);
  let assigned = 0;
  const added: ObservedSpan[] = ceiling.map((c, i) => {
    const share = i === ceiling.length - 1 ? shortfall - assigned : Math.floor((shortfall * weights[i]) / totalWeight);
    assigned += share;
    return {
      traceId: c.last.traceId,
      spanId: `${c.last.spanId}-recovered`,
      parentId: c.last.parentId,
      service: c.last.service,
      name: "durable_object_storage_exec",
      kind: c.last.kind,
      startMs: c.last.startMs,
      durationMs: 0,
      outcome: "ok",
      attributes: {
        "db.query.text": RECOVERED_SQL,
        "cloudflare.durable_object.response.rows_read": 0,
        "cloudflare.durable_object.response.rows_written": share,
      },
    };
  });
  report.recoveredRows = shortfall;
  report.warnings.push(
    `${ceiling.length} ${plural} wrote more than the runtime records between yields. SQLite changed ${sqlite.rowChanges} rows and the spans account for at most ${recorded}; the other ${shortfall} were added to ${ceiling.length === 1 ? "that invocation" : "those invocations"}, one billed row each. This is a floor: index entries written by the dropped statements are not in it.`,
  );
  return { spans: [...spans, ...added], report };
}

/**
 * Removes what the harness caused by asking: every trace that starts with
 * one of the Local Explorer's own calls into a Durable Object (reading its
 * SQLite, looking up its name). That is the question itself and anything the
 * object's constructor did when it was started to answer.
 */
export function withoutIntrospection(spans: ObservedSpan[]): ObservedSpan[] {
  const traces = new Set<string>();
  for (const s of spans) {
    if (s.parentId === null && s.kind === "jsrpc" && attrStr(s, "jsrpc.method").startsWith("__miniflare_")) traces.add(s.traceId);
  }
  if (traces.size === 0) return spans;
  return spans.filter((s) => !traces.has(s.traceId));
}
