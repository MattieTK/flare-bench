/**
 * Usage metering from runtime spans.
 *
 * The local Workers runtime records a span for every binding operation an app
 * performs — each D1 query with its rows read and written, each Durable Object
 * request and SQL statement, each KV, R2 and Queue call. This module turns
 * those spans into `UsageCounters`, so efficiency is measured from what the
 * built app actually did rather than estimated by the grader or reported by
 * the app.
 *
 * Pure: the harness fetches spans; this only interprets them.
 */

import {
  emptyCounters,
  isScan,
  STANDING_NOISE,
  type BackgroundMeasurement,
  type PhaseMeasurement,
  type StandingMeasurement,
  type StandingStretch,
  type UsageCounters,
} from "./usage.ts";
import { storageOp, type CeilingReport } from "./span-ceiling.ts";
import { auditPlatformLimits, type LimitAudit } from "./platform-limits.ts";
import type { PeakAudit } from "./peak-throughput.ts";

export interface ObservedSpan {
  traceId: string;
  spanId: string;
  parentId: string | null;
  /** Worker (or runtime-internal service) that emitted the span. */
  service: string;
  name: string;
  kind: string;
  startMs: number;
  durationMs: number;
  outcome: string;
  attributes: Record<string, unknown> | null;
}

/** A SQL statement shape and what it cost across the measured window. */
export interface QueryStat {
  store: "d1" | "do";
  /** Statement text, whitespace-collapsed and truncated. */
  sql: string;
  calls: number;
  rowsRead: number;
  rowsWritten: number;
  /** Largest rows-read of any single call. */
  maxRowsRead: number;
  scans: number;
}

export interface SpanUsage {
  counters: UsageCounters;
  /** Operations seen that have no published price (Cache API, outbound fetch). */
  unpriced: Record<string, number>;
  /** Statements ranked by rows read: where the row bill comes from. */
  topQueries: QueryStat[];
  /** Span names the mapper does not recognise, so gaps are visible. */
  unmapped: Record<string, number>;
  /**
   * Worker requests counted from their children because the request's own
   * span was never stored. Included in `counters.workerRequests`.
   */
  inferredRequests: number;
  spans: number;
}

export interface SpanUsageOptions {
  /**
   * Services that are Workflows engines rather than user Workers. Durable
   * Object requests and storage operations made by an engine are the
   * platform's bookkeeping — billed through Workflows steps — not the app's
   * Durable Object usage.
   */
  workflowServices?: string[];
  /**
   * The full span set to resolve ancestors in, when `spans` is a subset (one
   * phase). Defaults to `spans`.
   */
  ancestry?: ObservedSpan[];
  /** How many statements to keep in `topQueries`. */
  topQueries?: number;
}

const R2_CLASS_A = new Set([
  "PutObject",
  "CopyObject",
  "ListObjects",
  "ListObjectsV2",
  "ListBuckets",
  "PutBucket",
  "CreateMultipartUpload",
  "UploadPart",
  "UploadPartCopy",
  "CompleteMultipartUpload",
  "ListMultipartUploads",
  "ListParts",
]);
const R2_CLASS_B = new Set(["GetObject", "HeadObject", "HeadBucket"]);
const R2_FREE = new Set(["DeleteObject", "DeleteObjects", "AbortMultipartUpload"]);

/** Statements the local runtime issues for its own bookkeeping. */
const RUNTIME_INTERNAL_SQL = /__miniflare_|\b_cf_(KV|METADATA|ALARM)\b/;
/** RPC noise from the Vite dev module runner (absent when serving built output). */
const DEV_RUNNER_NOISE = /__VITE_RUNNER_OBJECT__|executeCallback/;

function attr(span: ObservedSpan, key: string): unknown {
  return span.attributes?.[key];
}

function attrNum(span: ObservedSpan, key: string): number {
  const v = attr(span, key);
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function attrStr(span: ObservedSpan, key: string): string {
  const v = attr(span, key);
  return typeof v === "string" ? v : "";
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().slice(0, 240);
}

/** Upper bound on rows a statement can return, when the text makes it knowable. */
function returnedRowsBound(operation: string, sql: string): number | null {
  if (operation === "first") return 1;
  const limit = sql.match(/\blimit\s+(\d+)\s*(?:offset\s+\d+\s*)?;?\s*$/i);
  return limit ? Number(limit[1]) : null;
}

/** Total length of the union of [start, end) intervals, in the intervals' unit. */
export function unionLength(intervals: Array<[number, number]>): number {
  const sorted = intervals
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = 0;
  let curEnd = -Infinity;
  for (const [s, e] of sorted) {
    if (s > curEnd) {
      if (curEnd > curStart) total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    } else if (e > curEnd) {
      curEnd = e;
    }
  }
  if (curEnd > curStart) total += curEnd - curStart;
  return total;
}

/**
 * Converts a set of spans into usage counters.
 *
 * Mapping to billable units follows the rate card's rules:
 * - a Worker request is a root HTTP, queue-batch or cron invocation; Service
 *   Binding and RPC hops between Workers are free and are not counted
 * - a Durable Object request is one `durable_object_subrequest` (fetch or RPC
 *   session) or one alarm invocation; an incoming hibernatable WebSocket
 *   message is counted separately because it bills at 20:1
 * - Durable Object duration is wall-clock time with at least one request in
 *   flight per object (overlapping requests to one object do not double bill)
 * - D1 and Durable Object SQL bill the rows the runtime reports read and
 *   written; KV-style Durable Object storage calls count as one row each
 * - a queue message costs three operations: write, read, delete
 *
 * Not observable from spans, and left at zero: CPU time (the local runtime
 * reports 0), Dynamic Worker loads, AI neurons, Analytics Engine points,
 * non-hibernating WebSocket messages, and queue redeliveries.
 */
export function usageFromSpans(
  spans: ObservedSpan[],
  options: SpanUsageOptions = {},
): SpanUsage {
  const counters = emptyCounters();
  const unpriced: Record<string, number> = {};
  const unmapped: Record<string, number> = {};
  const queries = new Map<string, QueryStat>();
  const workflowServices = new Set(options.workflowServices ?? []);
  const byId = new Map((options.ancestry ?? spans).map((s) => [s.spanId, s]));

  // The nearest enclosing Durable Object invocation decides whose object a
  // storage call belongs to. Memoized because traces are deep and wide.
  const engineMemo = new Map<string, boolean>();
  const insideWorkflowEngine = (span: ObservedSpan): boolean => {
    if (workflowServices.size === 0) return false;
    const path: string[] = [];
    let cur: ObservedSpan | undefined = span;
    let verdict = false;
    for (let depth = 0; cur && depth < 64; depth++) {
      const known = engineMemo.get(cur.spanId);
      if (known !== undefined) {
        verdict = known;
        break;
      }
      path.push(cur.spanId);
      if (cur !== span && cur.name === "durable_object_subrequest") {
        verdict = workflowServices.has(cur.service);
        break;
      }
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    for (const id of path) engineMemo.set(id, verdict);
    return verdict;
  };

  const note = (bag: Record<string, number>, key: string, n = 1) => {
    bag[key] = (bag[key] ?? 0) + n;
  };
  const recordQuery = (
    store: QueryStat["store"],
    sql: string,
    rowsRead: number,
    rowsWritten: number,
    scan: boolean,
  ) => {
    const text = normalizeSql(sql);
    const key = `${store}:${text}`;
    const stat = queries.get(key) ?? {
      store,
      sql: text,
      calls: 0,
      rowsRead: 0,
      rowsWritten: 0,
      maxRowsRead: 0,
      scans: 0,
    };
    stat.calls++;
    stat.rowsRead += rowsRead;
    stat.rowsWritten += rowsWritten;
    stat.maxRowsRead = Math.max(stat.maxRowsRead, rowsRead);
    if (scan) stat.scans++;
    queries.set(key, stat);
  };

  const doIntervals = new Map<string, Array<[number, number]>>();
  const doRequestsByObject = new Map<string, number>();
  const addDoInterval = (objectKey: string, span: ObservedSpan) => {
    const list = doIntervals.get(objectKey) ?? [];
    list.push([span.startMs, span.startMs + span.durationMs]);
    doIntervals.set(objectKey, list);
  };

  let upgrades = 0;
  let hibernatableEvents = 0;

  // The local runtime does not always store the span of the invocation
  // itself: a request that calls a service binding with nothing behind it
  // keeps its children and loses its root (seen with cf 1.0.0-rc.9). Each
  // parent that is referenced and absent is one such invocation.
  const lostParents = new Set<string>();

  for (const span of spans) {
    const { name, kind } = span;
    if (span.parentId !== null && !byId.has(span.parentId)) {
      lostParents.add(`${span.traceId}:${span.parentId}`);
    }

    // ---- invocations -------------------------------------------------
    if (kind === "http") {
      if (span.parentId === null) counters.workerRequests++;
      if (attrNum(span, "http.response.status_code") === 101) upgrades++;
      continue;
    }
    if (kind === "queue" && name === "queue") {
      counters.workerRequests++;
      continue;
    }
    if (kind === "scheduled" && name !== "alarm") {
      counters.workerRequests++;
      continue;
    }
    if (name === "alarm") {
      if (insideWorkflowEngine(span)) continue;
      counters.doRequests++;
      addDoInterval("alarm", span);
      continue;
    }
    if (kind === "websocket") {
      hibernatableEvents++;
      counters.doWsMessages++;
      addDoInterval("websocket", span);
      continue;
    }
    if (name === "durable_object_subrequest") {
      if (workflowServices.has(span.service)) continue;
      counters.doRequests++;
      const objectId = attrStr(span, "objectId") || "unknown";
      doRequestsByObject.set(objectId, (doRequestsByObject.get(objectId) ?? 0) + 1);
      addDoInterval(objectId, span);
      continue;
    }
    if (kind === "jsrpc" || name === "jsRpcSession" || name === "jsRpcCall") {
      // RPC plumbing; the billable unit is the enclosing subrequest.
      continue;
    }

    // ---- Durable Object storage ---------------------------------------
    if (name.startsWith("durable_object_storage_")) {
      const op = storageOp(name);
      if (op === "exec") {
        const sql = attrStr(span, "db.query.text");
        if (RUNTIME_INTERNAL_SQL.test(sql) || insideWorkflowEngine(span)) continue;
        const read = attrNum(span, "cloudflare.durable_object.response.rows_read");
        const written = attrNum(span, "cloudflare.durable_object.response.rows_written");
        counters.doRowsRead += read;
        counters.doRowsWritten += written;
        recordQuery("do", sql, read, written, false);
        continue;
      }
      if (insideWorkflowEngine(span)) continue;
      if (op === "get" || op === "list") counters.doRowsRead++;
      else if (op === "put" || op === "delete" || op === "setAlarm" || op === "deleteAlarm") {
        counters.doRowsWritten++;
      } else if (op !== "getAlarm" && op !== "transaction" && op !== "sync") {
        note(unmapped, name);
      }
      continue;
    }

    // ---- D1 -----------------------------------------------------------
    if (kind === "d1") {
      const operation = attrStr(span, "db.operation.name") || name.replace(/^d1_/, "");
      const statements = Math.max(1, attrNum(span, "db.operation.batch.size"));
      const read = attrNum(span, "cloudflare.d1.response.rows_read");
      const written = attrNum(span, "cloudflare.d1.response.rows_written");
      const sql = attrStr(span, "db.query.text");
      counters.d1Queries += statements;
      counters.d1RowsRead += read;
      counters.d1RowsWritten += written;
      let scan = false;
      if (statements === 1 && /^\s*(select|with)\b/i.test(sql)) {
        const bound = returnedRowsBound(operation, sql);
        scan = bound !== null && isScan(read, bound);
        if (scan) counters.d1ScanQueries++;
      }
      // A batch repeats one statement shape; key it by the first line.
      recordQuery("d1", statements > 1 ? sql.split("\n")[0] : sql, read, written, scan);
      continue;
    }

    // ---- KV -----------------------------------------------------------
    if (kind === "kv") {
      const keys = Math.max(1, attrNum(span, "cloudflare.kv.query.keys.count"));
      if (name === "kv_get" || name === "kv_getWithMetadata") counters.kvReads += keys;
      else if (name === "kv_put") counters.kvWrites += keys;
      else if (name === "kv_delete") counters.kvDeletes += keys;
      else if (name === "kv_list") counters.kvLists++;
      else note(unmapped, name);
      continue;
    }

    // ---- R2 -----------------------------------------------------------
    if (kind === "r2") {
      const op = attrStr(span, "cloudflare.r2.operation");
      if (R2_CLASS_A.has(op)) {
        counters.r2ClassA++;
        if (op.startsWith("ListObjects")) counters.r2Lists++;
      } else if (R2_CLASS_B.has(op)) counters.r2ClassB++;
      else if (!R2_FREE.has(op)) note(unmapped, `r2:${op || name}`);
      continue;
    }

    // ---- Queues -------------------------------------------------------
    if (name === "queue_send" || name === "queue_sendBatch") {
      const messages = Math.max(1, attrNum(span, "cloudflare.queue.batch.size"));
      counters.queueMessages += messages;
      counters.queueOperations += messages * 3;
      continue;
    }

    // ---- no published price --------------------------------------------
    if (kind === "cache") {
      note(unpriced, name);
      continue;
    }
    if (kind === "fetch") {
      note(unpriced, "outbound_fetch");
      continue;
    }

    if (DEV_RUNNER_NOISE.test(name)) continue;
    note(unmapped, `${kind}/${name}`);
  }

  // Duration: per object, time with at least one request in flight.
  let activeMs = 0;
  for (const intervals of doIntervals.values()) activeMs += unionLength(intervals);
  counters.doActiveMs = Math.round(activeMs);

  counters.doObjects = doRequestsByObject.size;
  const busiest = Math.max(0, ...doRequestsByObject.values());
  const objectRequests = [...doRequestsByObject.values()].reduce((s, n) => s + n, 0);
  counters.doBusiestShare =
    objectRequests > 0 ? Math.round((busiest / objectRequests) * 1000) / 1000 : 0;

  // A WebSocket upgrade with hibernatable events is a hibernating socket; an
  // upgrade with none means the object holds the socket itself and stays
  // billable for the connection's lifetime.
  if (hibernatableEvents > 0) counters.wsHibernatable = Math.max(upgrades, 1);
  else counters.wsStandard = upgrades;

  const topQueries = [...queries.values()]
    .sort((a, b) => b.rowsRead + b.rowsWritten - (a.rowsRead + a.rowsWritten))
    .slice(0, options.topQueries ?? 8);

  counters.workerRequests += lostParents.size;

  return {
    counters,
    unpriced,
    topQueries,
    unmapped,
    inferredRequests: lostParents.size,
    spans: spans.length,
  };
}

export interface PhaseWindow {
  phaseId: string;
  /** Operations the workload performed in the phase. */
  ops: number;
  startMs: number;
  endMs: number;
}

export interface PhasedSpans {
  /** Spans per phase, in window order. */
  phases: Array<{ window: PhaseWindow; spans: ObservedSpan[] }>;
  /** Spans that began outside every window (setup, correctness probes). */
  unattributed: ObservedSpan[];
}

/**
 * Assigns spans to workload phases by when each span began.
 *
 * Attribution is per span, not per trace: a long-lived trace (a WebSocket
 * connection opened during setup, a workflow run) keeps emitting spans for
 * work done in later phases, and that work belongs to the phase it happened
 * in. Background work a phase causes (a queue consumer batch, an alarm) is
 * attributed to the window it runs in, so a phase should wait for its
 * background work before it ends.
 */
export function attributeSpansToPhases(
  spans: ObservedSpan[],
  windows: PhaseWindow[],
): PhasedSpans {
  const ordered = [...windows].sort((a, b) => a.startMs - b.startMs);
  const buckets = ordered.map((window) => ({ window, spans: [] as ObservedSpan[] }));
  const unattributed: ObservedSpan[] = [];
  for (const s of spans) {
    const start = s.startMs;
    const bucket = buckets.find(
      (b) => start >= b.window.startMs && start < b.window.endMs,
    );
    if (bucket) bucket.spans.push(s);
    else unattributed.push(s);
  }
  return { phases: buckets, unattributed };
}

/** One invocation of a scheduled handler and everything it did. */
export interface ScheduledRun {
  root: ObservedSpan;
  spans: ObservedSpan[];
}

/**
 * Separates what scheduled handlers did (Durable Object alarms, cron runs)
 * from what requests did. A scheduled invocation is the root of its own
 * trace, so its work is every span of that trace.
 *
 * Alarms of a Workflows engine stay with the foreground: they are the
 * platform's bookkeeping, already excluded from usage and billed as steps.
 */
export function splitScheduled(
  spans: ObservedSpan[],
  options: Pick<SpanUsageOptions, "workflowServices"> = {},
): { foreground: ObservedSpan[]; runs: ScheduledRun[] } {
  const engines = new Set(options.workflowServices ?? []);
  const runs = new Map<string, ScheduledRun>();
  for (const s of spans) {
    if (s.parentId === null && s.kind === "scheduled" && !engines.has(s.service)) {
      runs.set(s.traceId, { root: s, spans: [] });
    }
  }
  const foreground: ObservedSpan[] = [];
  for (const s of spans) {
    const run = runs.get(s.traceId);
    if (run) run.spans.push(s);
    else foreground.push(s);
  }
  return {
    foreground,
    runs: [...runs.values()].sort((a, b) => a.root.startMs - b.root.startMs),
  };
}

/**
 * What scheduled work costs per second of steady traffic. See
 * `BackgroundMeasurement` for the three cases.
 */
export function measureBackground(
  spans: ObservedSpan[],
  steady: { startMs: number; endMs: number },
  options: SpanUsageOptions = {},
): BackgroundMeasurement {
  const { runs } = splitScheduled(spans, options);
  const inside = runs.filter((r) => r.root.startMs >= steady.startMs && r.root.startMs < steady.endMs);
  const steadySeconds = Math.max(0, (steady.endMs - steady.startMs) / 1000);
  const usageOf = (counted: ScheduledRun[]) =>
    usageFromSpans(
      counted.flatMap((r) => r.spans),
      { ...options, ancestry: options.ancestry ?? spans },
    ).counters;

  const alarmPending = spans.some((s) => {
    if (s.name !== "durable_object_storage_setAlarm") return false;
    const at = Date.parse(String(s.attributes?.["cloudflare.durable_object.alarm.scheduled_time"] ?? ""));
    return Number.isFinite(at) && at >= steady.endMs;
  });
  const base = { steadySeconds, runs: inside.length, runsElsewhere: runs.length - inside.length, alarmPending };

  if (inside.length >= 2) {
    const starts = inside.map((r) => r.root.startMs);
    const gaps = starts.slice(1).map((t, i) => (t - starts[i]) / 1000).sort((a, b) => a - b);
    const mid = gaps.length >> 1;
    const median = gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;
    return {
      ...base,
      basis: "cadence",
      seconds: (starts[starts.length - 1] - starts[0]) / 1000,
      counters: usageOf(inside.slice(1)),
      intervalSeconds: Math.round(median * 10) / 10,
    };
  }
  if (inside.length === 1) {
    return { ...base, basis: "single-run", seconds: steadySeconds, counters: usageOf(inside), intervalSeconds: null };
  }
  return { ...base, basis: "none", seconds: 0, counters: emptyCounters(), intervalSeconds: null };
}

/** A stretch a grader held some of the task's standing things at rest for, with nothing asked of the app. */
export interface StandingWindow {
  /** How many of the things existed. */
  population: number;
  startMs: number;
  endMs: number;
}

/** Shares and counts of objects are not sums, and a difference of them means nothing. */
const NOT_ADDITIVE = new Set<keyof UsageCounters>(["doObjects", "doBusiestShare"]);

/**
 * What scheduled handlers did for things at rest. See `StandingMeasurement`.
 *
 * Only scheduled work is counted: whatever the grader goes on asking while
 * the things rest (it may be reading a feed) was asked for. The stretches
 * compared are the one with the fewest things and the one with the most.
 *
 * The runtime does not say which object an alarm rang on, so runs are told
 * apart only by kind: alarms, and each Worker's scheduled handler. That is
 * enough for the two cases that matter. A timer that belongs to the app and
 * not to the things (a flush every ten seconds, a trigger every minute) runs
 * as often with many at rest as with few, give or take the run that fell on
 * the edge of a stretch, and for it only what each run did is compared. A
 * timer each thing has runs more often the more of them there are.
 */
export function measureStanding(
  spans: ObservedSpan[],
  windows: StandingWindow[],
  options: SpanUsageOptions = {},
): StandingMeasurement {
  const nothing = { thingSeconds: 0, counters: emptyCounters(), runs: 0 };
  if (windows.length === 0) return { basis: "none", ...nothing };
  const { runs } = splitScheduled(spans, options);
  const usageOf = (counted: ScheduledRun[]) =>
    usageFromSpans(
      counted.flatMap((r) => r.spans),
      { ...options, ancestry: options.ancestry ?? spans },
    ).counters;
  const stretch = (w: StandingWindow) => {
    const inside = runs.filter((r) => r.root.startMs >= w.startMs && r.root.startMs < w.endMs);
    const byKind = new Map<string, ScheduledRun[]>();
    for (const r of inside) {
      const kind = `${r.root.service}\u0000${r.root.name}`;
      const of = byKind.get(kind);
      if (of) of.push(r);
      else byKind.set(kind, [r]);
    }
    const summary: StandingStretch = {
      population: w.population,
      seconds: Math.max(0, (w.endMs - w.startMs) / 1000),
      runs: inside.length,
      counters: usageOf(inside),
      mostCalls:
        auditPlatformLimits(
          inside.flatMap((r) => r.spans),
          { workflowServices: options.workflowServices },
        ).peaks["subrequests-per-invocation"] ?? 0,
    };
    return { byKind, summary };
  };
  const ordered = [...windows].sort((a, b) => a.population - b.population || a.startMs - b.startMs);
  const lo = stretch(ordered[0]);
  if (ordered.length < 2) return { basis: "none", low: lo.summary, ...nothing };
  const hi = stretch(ordered[ordered.length - 1]);
  const added = hi.summary.population - lo.summary.population;
  if (added <= 0 || lo.summary.seconds <= 0 || hi.summary.seconds <= 0) {
    return { basis: "none", low: lo.summary, high: hi.summary, ...nothing };
  }

  // The shorter stretch is read as if it had been as long as the other.
  const stretchRatio = hi.summary.seconds / lo.summary.seconds;
  const floor = STANDING_NOISE * added;
  const counters = emptyCounters();
  let moreRuns = 0;
  for (const [kind, hiRuns] of hi.byKind) {
    const loRuns = lo.byKind.get(kind) ?? [];
    const before = loRuns.length * stretchRatio;
    const after = hiRuns.length;
    const sameTimers = loRuns.length > 0 && Math.abs(after - before) <= Math.max(1, 0.02 * Math.max(before, after));
    const did = { lo: usageOf(loRuns), hi: usageOf(hiRuns) };
    for (const key of Object.keys(counters) as (keyof UsageCounters)[]) {
      if (NOT_ADDITIVE.has(key)) continue;
      const more = sameTimers
        ? (did.hi[key] / after - did.lo[key] / loRuns.length) * after
        : did.hi[key] - did.lo[key] * stretchRatio;
      if (more >= floor) counters[key] += more;
    }
    if (!sameTimers && after - before >= floor) moreRuns += after - before;
  }
  return {
    basis: "difference",
    low: lo.summary,
    high: hi.summary,
    thingSeconds: added * hi.summary.seconds,
    counters,
    runs: Math.round(moreRuns),
  };
}

/** Usage measured for one evaluated app, split by workload phase. */
export interface MeasuredUsage {
  /** Where the numbers came from. */
  source: "runtime-spans";
  phases: PhaseMeasurement[];
  /**
   * Scheduled work under steady traffic, when the grader sent any. With it,
   * `phases` hold only what requests did.
   */
  background?: BackgroundMeasurement;
  /** What scheduled handlers did for things at rest, when the grader held any. */
  standing?: StandingMeasurement;
  /** Usage from setup and correctness probes, outside every phase. */
  unattributed: UsageCounters;
  /** All usage across the session. */
  total: UsageCounters;
  topQueries: QueryStat[];
  unpriced: Record<string, number>;
  spans: number;
  /** Worker requests counted from their children; see `SpanUsage`. */
  inferredRequests?: number;
  /**
   * Present when an invocation wrote more than the runtime records spans
   * for, or SQLite's own count of changed rows disagrees with the spans.
   */
  ceiling?: CeilingReport;
  /** The most any one invocation did against the limits production enforces and the local runtime does not. */
  limits?: LimitAudit;
  /** What each object, database, key and queue would be sent at the task's stated peaks, when the grader ran any. */
  peaks?: PeakAudit;
  /** Reasons the measurement may be incomplete. Empty means trusted. */
  warnings: string[];
}

/**
 * The phase that stands for the task's per-operation cost: the one with the
 * most operations (the load test). Null when the grader declared no phases.
 */
export function primaryPhase(usage: MeasuredUsage): PhaseMeasurement | null {
  let best: PhaseMeasurement | null = null;
  for (const phase of usage.phases) {
    if (!best || phase.ops > best.ops) best = phase;
  }
  return best;
}
