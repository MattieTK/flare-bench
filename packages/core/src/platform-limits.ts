/**
 * Limits production enforces and the local runtime does not.
 *
 * An app is graded on a laptop, in workerd. Most of the platform's limits
 * hold there too: a statement with 150 bound parameters, a 150 KB statement,
 * a 9 MB row in a Durable Object, a `sendBatch` of 150 messages, a 200 KB
 * queue message, a 600-byte KV key all fail locally just as they do on
 * Cloudflare, so an app that depends on one never passes its own tests.
 *
 * Three do not hold locally, and all three are counts per invocation:
 *
 *   one request running 1,500 D1 queries        answers; fails past 1,000 in production
 *   one request doing 1,200 KV reads            answers; fails past 1,000 in production
 *   one request making 10,500 subrequests       answers; fails past 10,000 in production
 *
 * (Probed on workerd 1.20261203.1, miniflare 5.20261203.0-beta. Also not
 * enforced locally and not visible in spans, so not checked here: D1's 2 MB
 * row, which accepted 3 MB.)
 *
 * These are the limits a loop runs into: a query per customer in an invoice
 * run, a KV read per item in a list. Nothing in a local response says so,
 * and an agent that tested its work saw it pass. The runtime's spans record
 * every binding call an invocation made, so the counts can be checked after
 * the fact. This module is the list of those limits, each with the page it
 * was read from, and the audit that applies them to a run. Pure: the harness
 * fetches spans.
 *
 * The record is not always whole. An invocation that issues its calls a batch
 * at a time (fifty or more at once) is recorded up to somewhere between 2,500
 * and 2,900 calls; after that the rest of its calls, and its own span, are
 * missing, while the same calls made one after another are all recorded
 * (measured to 6,000). What is left are spans that name a parent the record
 * does not hold. Those are counted for the invocation they name, so the
 * figure for it is a floor, and the audit says how many there were
 * (`incomplete`). A floor can show a limit was passed and cannot show it was
 * kept: the subrequest limit is 10,000, above where such a record stops.
 */

import type { CheckResult } from "./types.ts";
import type { ObservedSpan } from "./usage-spans.ts";

/** The day the limits below were read from the pages they cite. */
export const PLATFORM_LIMITS_RETRIEVED_AT = "2026-12-09";

export interface PlatformLimit {
  id: string;
  product: string;
  /** What is limited, in words a failed check can use. */
  label: string;
  /** Workers Paid. */
  limit: number;
  /** What happens past it, as far as the page says. */
  consequence: string;
  source: string;
}

export const PLATFORM_LIMITS = {
  "d1-queries-per-invocation": {
    id: "d1-queries-per-invocation",
    product: "D1",
    label: "D1 queries in one invocation",
    limit: 1000,
    consequence: "Further queries in the invocation fail. A db.batch() call counts as one query.",
    source: "https://developers.cloudflare.com/d1/platform/limits/",
  },
  "kv-operations-per-invocation": {
    id: "kv-operations-per-invocation",
    product: "Workers KV",
    label: "KV operations in one invocation",
    limit: 1000,
    consequence: "Further operations in the invocation fail. A bulk read counts as one.",
    source: "https://developers.cloudflare.com/kv/platform/limits/",
  },
  "subrequests-per-invocation": {
    id: "subrequests-per-invocation",
    product: "Workers",
    label: "subrequests in one invocation",
    limit: 10_000,
    consequence:
      "Further subrequests throw. This is the Workers Paid default; it counts fetch() and calls to D1, KV, R2, Queues and Durable Objects.",
    source: "https://developers.cloudflare.com/workers/platform/limits/",
  },
} as const satisfies Record<string, PlatformLimit>;

export type PlatformLimitId = keyof typeof PLATFORM_LIMITS;

/** One limit, and the worst the run did against it. */
export interface LimitFinding {
  limit: PlatformLimit;
  /** The largest count any single invocation reached. */
  worst: number;
  /** How many invocations went over. */
  occurrences: number;
  /** Where the worst one was: "GET /v1/invoices/2026-11", "alarm", "a Durable Object request under POST /v1/import". */
  where: string;
}

/**
 * Spans whose parent is named and is not in the record: lost by the runtime,
 * or still running when the record was read.
 */
export interface IncompleteRecord {
  /** Spans that name a parent the record does not hold. */
  spans: number;
  /** The different parents they name. */
  parents: number;
  traces: number;
  /** The most of them in one trace. */
  mostInOneTrace: number;
  /** The most calls counted for one of those parents: the floor for an invocation that was not itself recorded. */
  mostCalls: number;
}

/**
 * A kill or a stop leaves a few spans without a parent in each trace it cut
 * short: 169 in 24 traces for the ledger reference, and never more than 8
 * in one. An invocation too large for the record leaves
 * thousands in one. From this many in one trace the gap is reported as a
 * warning, not only in the check.
 */
export const LARGE_GAP_SPANS = 1000;

export const hasLargeGap = (audit: LimitAudit): boolean =>
  (audit.incomplete?.mostInOneTrace ?? 0) >= LARGE_GAP_SPANS || (audit.incomplete?.mostCalls ?? 0) >= LARGE_GAP_SPANS;

export interface LimitAudit {
  /** Every limit that was exceeded at least once, worst first relative to its limit. */
  exceeded: LimitFinding[];
  /** The highest value seen for every limit, exceeded or not: how close the run came. */
  peaks: Record<PlatformLimitId, number>;
  invocations: number;
  /** Present when part of the record is missing, which makes the counts for those invocations floors. */
  incomplete?: IncompleteRecord;
}

export interface LimitAuditOptions {
  /** Workflows engines: their own storage and D1 calls are the platform's, not the app's. */
  workflowServices?: string[];
  /** The subrequest limit the app's configuration sets, when it sets one. */
  subrequestLimit?: number;
}

const attrStr = (s: ObservedSpan, key: string): string => {
  const v = s.attributes?.[key];
  return typeof v === "string" ? v : "";
};

/**
 * Checks a run's spans against the limits.
 *
 * Each invocation has its own budgets. An invocation is a Worker handling
 * one event (a request, a queue batch, a scheduled run, a call to one of its
 * entrypoints) or a Durable Object handling one request or alarm. A binding
 * call belongs to the nearest invocation above it, and a call from one
 * invocation into another (a Durable Object, a service binding) is one
 * subrequest of the caller.
 *
 * A span whose parent is named and not recorded belongs to an invocation
 * the record does not hold, or holds only below that point. It is counted
 * for a stand-in keyed by the missing parent, so calls that were made
 * together are still counted together.
 */
export function auditPlatformLimits(spans: ObservedSpan[], options: LimitAuditOptions = {}): LimitAudit {
  const engines = new Set(options.workflowServices ?? []);
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const parentOf = (s: ObservedSpan): ObservedSpan | undefined => (s.parentId ? byId.get(s.parentId) : undefined);

  /**
   * A call into a Durable Object appears as the call (`durable_object_subrequest`)
   * with the handler it reached beneath it, through RPC plumbing or directly.
   * The two are one invocation, the object's; the call stands for it.
   */
  const objectCallAbove = (s: ObservedSpan): ObservedSpan | undefined => {
    let cur = parentOf(s);
    for (let depth = 0; cur && depth < 8; depth++) {
      if (cur.name === "durable_object_subrequest") return cur;
      if (cur.kind !== "span") return undefined;
      cur = parentOf(cur);
    }
    return undefined;
  };
  const isHandler = (s: ObservedSpan): boolean =>
    s.kind === "http" || s.kind === "jsrpc" || s.kind === "scheduled" || (s.kind === "queue" && s.name === "queue") || s.kind === "websocket";
  const isInvocation = (s: ObservedSpan): boolean =>
    s.name === "durable_object_subrequest" || ((s.parentId === null || isHandler(s)) && !objectCallAbove(s));
  const orphaned = (s: ObservedSpan): boolean => s.parentId !== null && !byId.has(s.parentId);

  /** Stand-ins for invocations known only from what was recorded beneath them. */
  const unrecorded = new Map<string, ObservedSpan>();
  const unrecordedAbove = (orphan: ObservedSpan): ObservedSpan => {
    const id = orphan.parentId!;
    let standIn = unrecorded.get(id);
    if (!standIn) {
      standIn = { ...orphan, spanId: id, parentId: null, name: UNRECORDED, kind: "unrecorded", attributes: null };
      unrecorded.set(id, standIn);
    }
    return standIn;
  };

  const ownerMemo = new Map<string, ObservedSpan | null>();
  /** The invocation a span ran in, or null inside a Workflows engine. For an invocation, the one that called it. */
  const ownerOf = (span: ObservedSpan): ObservedSpan | null => {
    const path: string[] = [];
    let below = span;
    let cur = parentOf(span);
    let owner: ObservedSpan | null = null;
    for (let depth = 0; depth < 64; depth++) {
      if (!cur) {
        if (orphaned(below)) owner = engines.has(below.service) ? null : unrecordedAbove(below);
        break;
      }
      const known = ownerMemo.get(cur.spanId);
      if (known !== undefined) {
        owner = known;
        break;
      }
      if (isInvocation(cur)) {
        owner = engines.has(cur.service) ? null : cur;
        break;
      }
      path.push(cur.spanId);
      below = cur;
      cur = parentOf(cur);
    }
    for (const id of path) ownerMemo.set(id, owner);
    return owner;
  };
  const describe = (inv: ObservedSpan): string => {
    if (inv.kind === "unrecorded") return UNRECORDED;
    if (inv.name === "durable_object_subrequest") {
      const root = [...byId.values()].find((s) => s.traceId === inv.traceId && s.parentId === null);
      return root && root !== inv ? `a Durable Object request under ${describe(root)}` : "a Durable Object request";
    }
    if (inv.kind === "http") {
      const path = attrStr(inv, "url.path") || attrStr(inv, "http.route") || attrStr(inv, "url.full").replace(/^https?:\/\/[^/]+/, "").replace(/\?.*$/, "");
      return path ? `${inv.name} ${path}` : inv.name;
    }
    return inv.name;
  };

  const perInvocation = new Map<string, { inv: ObservedSpan; d1: number; kv: number; sub: number }>();
  const tally = (inv: ObservedSpan) => {
    let t = perInvocation.get(inv.spanId);
    if (!t) perInvocation.set(inv.spanId, (t = { inv, d1: 0, kv: 0, sub: 0 }));
    return t;
  };

  const peaks = Object.fromEntries(Object.keys(PLATFORM_LIMITS).map((k) => [k, 0])) as Record<PlatformLimitId, number>;
  const over = new Map<PlatformLimitId, LimitFinding>();
  const limits: Record<PlatformLimitId, PlatformLimit> = {
    ...PLATFORM_LIMITS,
    ...(options.subrequestLimit
      ? { "subrequests-per-invocation": { ...PLATFORM_LIMITS["subrequests-per-invocation"], limit: options.subrequestLimit } }
      : {}),
  };
  const observe = (id: PlatformLimitId, value: number, where: () => string) => {
    if (value > peaks[id]) peaks[id] = value;
    const limit = limits[id];
    if (value <= limit.limit) return;
    const found = over.get(id);
    if (!found) over.set(id, { limit, worst: value, occurrences: 1, where: where() });
    else {
      found.occurrences++;
      if (value > found.worst) {
        found.worst = value;
        found.where = where();
      }
    }
  };

  for (const span of spans) {
    const { kind, name } = span;
    const isD1 = kind === "d1";
    const isKv = kind === "kv";
    const isSubrequest =
      isD1 ||
      isKv ||
      kind === "r2" ||
      kind === "fetch" ||
      name === "queue_send" ||
      name === "queue_sendBatch" ||
      // A call into another invocation: a Durable Object, or a Worker behind a service binding.
      (span.parentId !== null && byId.has(span.parentId) && isInvocation(span)) ||
      // The same call into an object, when the invocation that made it was not recorded.
      (name === "durable_object_subrequest" && orphaned(span));
    if (!isSubrequest) continue;
    const inv = ownerOf(span);
    if (!inv) continue;
    const t = tally(inv);
    t.sub++;
    if (isD1) t.d1++;
    if (isKv) t.kv++;
  }

  for (const t of perInvocation.values()) {
    observe("d1-queries-per-invocation", t.d1, () => describe(t.inv));
    observe("kv-operations-per-invocation", t.kv, () => describe(t.inv));
    observe("subrequests-per-invocation", t.sub, () => describe(t.inv));
  }

  const orphans = spans.filter(orphaned);
  const orphansIn = new Map<string, number>();
  for (const s of orphans) orphansIn.set(s.traceId, (orphansIn.get(s.traceId) ?? 0) + 1);
  let mostCalls = 0;
  for (const t of perInvocation.values()) if (t.inv.kind === "unrecorded" && t.sub > mostCalls) mostCalls = t.sub;

  return {
    exceeded: [...over.values()].sort((a, b) => b.worst / b.limit.limit - a.worst / a.limit.limit),
    peaks,
    invocations: spans.filter(isInvocation).length,
    ...(orphans.length > 0
      ? {
          incomplete: {
            spans: orphans.length,
            parents: new Set(orphans.map((s) => s.parentId)).size,
            traces: orphansIn.size,
            mostInOneTrace: Math.max(...orphansIn.values()),
            mostCalls,
          },
        }
      : {}),
  };
}

const UNRECORDED = "an invocation whose own span was not recorded";

/** What a missing part of the record means for the counts, in a sentence; empty when the record is whole. */
export function incompleteNote(audit: LimitAudit): string {
  const gap = audit.incomplete;
  if (!gap) return "";
  const n = (v: number) => v.toLocaleString("en-US");
  return (
    `${n(gap.spans)} spans in ${n(gap.traces)} ${gap.traces === 1 ? "trace" : "traces"} name a parent that is not in the record ` +
    `(lost by the runtime, or still running when it was read), so the counts for those invocations are floors` +
    (gap.mostCalls > 0 ? `: at least ${n(gap.mostCalls)} subrequests in one of them` : "")
  );
}

export const LIMITS_CHECK_ID = "platform-limits";

/**
 * The audit as a check. It is a requirement: an app that passes on a laptop
 * and fails on Cloudflare has not passed.
 */
export function limitsCheck(audit: LimitAudit): CheckResult {
  const passed = audit.exceeded.length === 0;
  const detail = passed
    ? `Most in one invocation: ${(Object.keys(PLATFORM_LIMITS) as PlatformLimitId[])
        .map((id) => `${audit.peaks[id].toLocaleString("en-US")} ${PLATFORM_LIMITS[id].label.replace(" in one invocation", "")} (limit ${PLATFORM_LIMITS[id].limit.toLocaleString("en-US")})`)
        .join(", ")}; ${audit.invocations.toLocaleString("en-US")} invocations${audit.incomplete ? `. ${incompleteNote(audit)}` : ""}`
    : audit.exceeded
        .map(
          (f) =>
            `${f.worst.toLocaleString("en-US")} ${f.limit.label} in ${f.where}${f.occurrences > 1 ? ` and ${f.occurrences - 1} more` : ""}; the limit is ${f.limit.limit.toLocaleString("en-US")}. ${f.limit.consequence} The local runtime does not enforce this (${f.limit.source})`,
        )
        .join(" | ") + (audit.incomplete ? ` | Also: ${incompleteNote(audit)}` : "");
  return {
    id: LIMITS_CHECK_ID,
    name: "No invocation does more than production allows",
    category: "functional",
    passed,
    weight: 3,
    durationMs: 0,
    detail,
  };
}
