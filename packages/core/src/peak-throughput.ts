/**
 * What one object, one database, one key and one queue can take.
 *
 * Cloudflare's storage products are made of single-threaded pieces. A Durable
 * Object runs one request at a time; so does a D1 database, which is a
 * Durable Object underneath. A KV key takes one write a second. A queue takes
 * 5,000 messages a second. None of this shows on a laptop, where the whole
 * app is one process answering a few hundred requests a second, and none of
 * it shows in a bill: a design that sends every request of a 20,000-a-second
 * peak to one object is cheap, correct in every test, and cannot run.
 *
 * The local runtime cannot be driven at a production peak either. What it
 * can do is run the traffic of a peak at a few small, known shares of it
 * (one, two and four hundredths, say), in real time. The spans say how many
 * requests each object, database, key and queue was sent in each stretch,
 * and the question is what that comes to at the whole peak.
 *
 * Work caused by requests is of two kinds. Some is done for every request:
 * a call to a shard for every claim. Twice the traffic, twice the calls.
 * And some levels off: a shard that asks its allocator whether units have
 * come back, and remembers the answer for a second, asks once a second
 * however many claims it gets. So does a cache refreshed once a second,
 * and so do requests collected for a few milliseconds and sent as one. A
 * straight line through two points cannot tell these apart, and gets the
 * second kind badly wrong: 64 shards each asking at most once a second
 * send 48 calls a second at 1% of a 20,000-a-second peak and 59 at 4%,
 * which a line reads as 400 at the peak. It is 64.
 *
 * So what is fitted is both at once: a rate of m·f + V·f/(K + f) at share
 * f of the peak, where m is what every request causes, V is the level the
 * rest settles at, and K is how soon it gets there. (The second term is
 * exactly what "at most once every T seconds, when asked" comes to under
 * steady arrivals.) Three shares are enough to tell a line from a curve.
 *
 * The counts are small, and a requirement must not turn on noise or on a
 * mechanism the measurement could not have seen. So each count is read as
 * a range, and the verdict asks for the least the rate at the peak can be
 * over every m, V and K that pass through all the ranges. That includes
 * the case where growth that looks proportional up to 4% of the peak
 * levels off somewhere above it, which no measurement at these shares can
 * rule out; the counts only bound how soon. An instance fails when even
 * that reading is over its limit. The estimate a result shows is the plain
 * one: proportional when the counts allow it, the best fit otherwise.
 *
 * How wide a count's range is depends on why counts vary. Requests spread
 * over instances by a hash land unevenly, so an instance that gets a
 * small share of what was counted is uncertain by about twice the square
 * root of its count. An instance that gets everything is not: paced
 * traffic sends the same number every time. Every count is allowed one
 * event at the edges of the stretch and two in a hundred for requests in
 * flight when it started or ended.
 *
 * Pure: the harness fetches spans and marks the stretches.
 */

import type { CheckResult } from "./types.ts";
import type { ObservedSpan } from "./usage-spans.ts";

/** The day the limits below were read from the pages they cite. */
export const THROUGHPUT_LIMITS_RETRIEVED_AT = "2026-12-09";

export interface ThroughputLimit {
  id: string;
  product: string;
  /** One of the things limited: "Durable Object". */
  instance: string;
  /** What is counted against it, plural: "requests". */
  unit: string;
  perSecond: number;
  /** What happens past it, as far as the page says. */
  consequence: string;
  source: string;
}

export const THROUGHPUT_LIMITS = {
  "do-requests-per-object": {
    id: "do-requests-per-object",
    product: "Durable Objects",
    instance: "Durable Object",
    unit: "requests",
    perSecond: 1000,
    consequence:
      "A soft limit and not a promise: an object runs one request at a time, so what it sustains depends on what each request does. Past it the object falls behind and its callers get overload errors.",
    source: "https://developers.cloudflare.com/durable-objects/platform/limits/",
  },
  "d1-queries-per-database": {
    id: "d1-queries-per-database",
    product: "D1",
    instance: "D1 database",
    unit: "queries",
    perSecond: 1000,
    consequence:
      "A database runs one query at a time: 1,000 a second is the most it can do when every query takes a millisecond, and a write takes several. Past it queries queue, then fail as overloaded. A db.batch() call counts as one.",
    source: "https://developers.cloudflare.com/d1/platform/limits/",
  },
  "kv-writes-per-key": {
    id: "kv-writes-per-key",
    product: "Workers KV",
    instance: "KV key",
    unit: "writes",
    perSecond: 1,
    consequence: "Further writes to the key within the second fail with a 429.",
    source: "https://developers.cloudflare.com/kv/api/write-key-value-pairs/",
  },
  "queue-messages-per-queue": {
    id: "queue-messages-per-queue",
    product: "Queues",
    instance: "queue",
    unit: "messages",
    perSecond: 5000,
    consequence: "send() and sendBatch() throw Too Many Requests until the producer slows down.",
    source: "https://developers.cloudflare.com/queues/platform/limits/",
  },
} as const satisfies Record<string, ThroughputLimit>;

export type ThroughputLimitId = keyof typeof THROUGHPUT_LIMITS;

/** A peak a task states: the traffic at its busiest, which the app must be able to take. */
export interface PeakSpec {
  id: string;
  /** What arrives at the peak, in words: "20,000 claims and 5,000 stock reads a second for one drop". */
  label: string;
}

/** One stretch of a peak's traffic, run at a share of its rates. */
export interface PeakWindow {
  peakId: string;
  /** The share of the peak the stretch ran at: 0.01 is one hundredth of every stated rate. */
  fraction: number;
  startMs: number;
  endMs: number;
}

/** What one object, database, key or queue was sent, and what that comes to at the peak. */
export interface InstanceRate {
  limit: ThroughputLimit;
  /** The object's id, the key, or a description where the runtime does not say which one. */
  instance: string;
  /** What it was sent at each share of the peak that was run. */
  measured: Array<{ fraction: number; count: number; perSecond: number }>;
  /** Of the rate at the whole peak: the part done for every request, which grows with the traffic. */
  withTraffic: number;
  /** And the part that has levelled off by then: something done at most so often, however busy it is. */
  regardless: number;
  /** The estimate: `withTraffic + regardless`. */
  atPeak: number;
  /**
   * The least it can be: every count read in the app's favour, and growth
   * allowed to level off as soon above the measured shares as the counts
   * permit. This is what is held against the limit.
   */
  atLeast: number;
}

export interface PeakResult {
  peakId: string;
  /** The stretches that were run, slowest first. */
  runs: Array<{ fraction: number; seconds: number }>;
  /** The busiest instance under each limit, for the limits the app touched. */
  busiest: InstanceRate[];
  /** Every limit with an instance over it: the worst instance, and how many are over. */
  exceeded: Array<{ worst: InstanceRate; instances: number }>;
  /**
   * Calls into Durable Objects that could not be traced to an object (see
   * `auditPeakThroughput`), as one rate. Not held against the app: nothing
   * shows they go to one place. Present when there were any.
   */
  unattributed?: InstanceRate;
  /** Why the result says less than it should. */
  caveats: string[];
}

export interface PeakAudit {
  peaks: PeakResult[];
}

export interface PeakAuditOptions {
  /** Workflows engines: their Durable Object calls are the platform's, not the app's. */
  workflowServices?: string[];
  /**
   * D1 databases the app declares. Spans do not say which database a query
   * went to, so queries are taken to be spread evenly over them: the least
   * any one database can be getting.
   */
  d1Databases?: number;
  /** Queues the app sends to, used the same way. */
  queues?: number;
  /**
   * Durable Objects that are the only one of their class, by id, from the
   * runtime's listing of what each class has stored when the run was over.
   * A call the record does not name is placed with one of these when the
   * method it called has only ever been seen answered by that object (see
   * `auditPeakThroughput`). Without the listing no call is placed this way.
   */
  loneObjects?: string[];
}

const attrStr = (s: ObservedSpan, key: string): string => {
  const v = s.attributes?.[key];
  return typeof v === "string" ? v : "";
};

/** One stretch as one instance saw it. */
export interface PeakRun {
  /** The share of the peak the stretch ran at. */
  fraction: number;
  seconds: number;
  /** What the instance was sent in it. */
  count: number;
  /**
   * Everything counted under the same limit in the stretch, over all
   * instances. The instance's share of it decides how much its count can
   * vary. Left out, the count is taken to be a small share of something
   * larger, which is the widest reading.
   */
  of?: number;
}

/** An instance counted fewer times than this over all stretches is too rare for a plain estimate to mean anything. */
const ENOUGH_TO_ESTIMATE = 20;

/** How far a count may be from what the same traffic would give on another day. */
function spread(run: PeakRun): number {
  const share = run.of && run.of > 0 ? Math.min(1, run.count / run.of) : 0;
  return 1 + Math.max(2 * Math.sqrt(Math.max(0, run.count * (1 - share))), 0.02 * run.count);
}

interface Ranged {
  f: number;
  rate: number;
  lo: number;
  hi: number;
}

const ranged = (runs: PeakRun[]): Ranged[] =>
  runs
    .filter((r) => r.fraction > 0 && r.seconds > 0)
    .map((r) => ({
      f: r.fraction,
      rate: r.count / r.seconds,
      lo: Math.max(0, r.count - spread(r)) / r.seconds,
      hi: (r.count + spread(r)) / r.seconds,
    }));

/**
 * How soon the part that levels off gets there, as a share of the peak:
 * 0 is "already there at any traffic", and each step is a fifth more.
 * Past the last one the term is a straight line for any purpose here.
 */
const HALF_WAYS: number[] = [0, ...Array.from({ length: 68 }, (_, i) => 0.0005 * 1.2 ** i)];

const levelAt = (f: number, K: number): number => (K === 0 ? 1 : f / (K + f));

/**
 * The lowest rate at the whole peak that the counts allow.
 *
 * Over every rate of the form m·f + V·f/(K + f) that passes through the
 * range of every count: the least it comes to at f = 1. For each K that is
 * a small linear programme in m and V, whose answer is at a corner. If
 * nothing passes through every range (the counts are not of this shape:
 * say they fell as traffic rose), the answer is the lowest any count allows.
 */
export function leastAtPeak(runs: PeakRun[]): number {
  const points = ranged(runs);
  if (points.length === 0) return 0;
  if (points.every((p) => p.lo <= 0)) return 0;
  let best: number | null = null;
  for (const K of HALF_WAYS) {
    const g = points.map((p) => levelAt(p.f, K));
    // Lines a·m + b·V = c: the two axes, and the bottom and top of each range.
    const lines: Array<[number, number, number]> = [
      [1, 0, 0],
      [0, 1, 0],
    ];
    points.forEach((p, i) => lines.push([p.f, g[i], p.lo], [p.f, g[i], p.hi]));
    for (let i = 0; i < lines.length; i++) {
      for (let j = i + 1; j < lines.length; j++) {
        const [a1, b1, c1] = lines[i];
        const [a2, b2, c2] = lines[j];
        const det = a1 * b2 - a2 * b1;
        if (Math.abs(det) < 1e-15) continue;
        const m = (c1 * b2 - c2 * b1) / det;
        const V = (a1 * c2 - a2 * c1) / det;
        if (m < -1e-9 || V < -1e-9) continue;
        const passes = points.every((p, n) => {
          const rate = m * p.f + V * g[n];
          const slack = 1e-9 * (1 + p.hi);
          return rate >= p.lo - slack && rate <= p.hi + slack;
        });
        if (!passes) continue;
        const atPeak = Math.max(0, m) + Math.max(0, V) * levelAt(1, K);
        if (best === null || atPeak < best) best = atPeak;
      }
    }
  }
  return best ?? points.reduce((least, p) => Math.min(least, p.lo), Number.POSITIVE_INFINITY);
}

/**
 * The plain estimate of the rate at the whole peak, in its two parts.
 *
 * Three points do not pin down three numbers well enough to read off at
 * twenty-five times the highest of them, so the estimate is the simplest
 * account the counts allow, not the full fit. If they allow that everything
 * is done per request, that is the reading: the rate in proportion to the
 * traffic. Otherwise it is the better of two: all of it levelling off
 * (V·f/(K + f)), or a part that has already levelled off plus a part per
 * request (V + m·f). When both fit equally, as they must with two shares,
 * the one that comes to less. With one share there is no telling what
 * grows with traffic, so all of it is taken to.
 */
export function estimateAtPeak(runs: PeakRun[]): { withTraffic: number; regardless: number } {
  const points = ranged(runs);
  if (points.length === 0) return { withTraffic: 0, regardless: 0 };
  const proportional = points.reduce((s, p) => s + p.f * p.rate, 0) / points.reduce((s, p) => s + p.f * p.f, 0);
  const least = points.reduce((most, p) => Math.max(most, p.lo / p.f), 0);
  const most = points.reduce((fewest, p) => Math.min(fewest, p.hi / p.f), Number.POSITIVE_INFINITY);
  if (points.length === 1 || least <= most) {
    return { withTraffic: Math.min(Math.max(proportional, least), Math.max(least, most)), regardless: 0 };
  }
  // Each count weighted by how well it is known.
  const w = points.map((p) => 1 / Math.max(1e-9, ((p.hi - p.lo) / 2) ** 2));
  const sum = (pick: (p: Ranged, i: number) => number) => points.reduce((s, p, i) => s + w[i] * pick(p, i), 0);
  const candidates: Array<{ error: number; m: number; level: number }> = [];

  // All of it levelling off. Half way only beyond the whole peak is growth in proportion by another name.
  for (const K of HALF_WAYS) {
    if (K >= 1) break;
    const g = points.map((p) => levelAt(p.f, K));
    const V = Math.max(0, sum((p, i) => g[i] * p.rate) / sum((_, i) => g[i] * g[i]));
    candidates.push({ error: sum((p, i) => (V * g[i] - p.rate) ** 2), m: 0, level: V * levelAt(1, K) });
  }
  // A part that has levelled off and a part per request.
  const ff = sum((p) => p.f * p.f);
  const f1 = sum((p) => p.f);
  const n = sum(() => 1);
  const fr = sum((p) => p.f * p.rate);
  const r1 = sum((p) => p.rate);
  const det = ff * n - f1 * f1;
  if (Math.abs(det) > 1e-18) {
    const m = (fr * n - r1 * f1) / det;
    const V = (ff * r1 - f1 * fr) / det;
    // Neither part can be negative; without one of them it is a case already covered.
    if (m >= 0 && V >= 0) candidates.push({ error: sum((p) => (m * p.f + V - p.rate) ** 2), m, level: V });
  }
  const inProportion = fr / ff;
  candidates.push({ error: sum((p) => (inProportion * p.f - p.rate) ** 2), m: inProportion, level: 0 });

  let best = candidates[0];
  for (const c of candidates) {
    const same = Math.abs(c.error - best.error) <= 1e-6 * (1 + best.error);
    if ((!same && c.error < best.error) || (same && c.m + c.level < best.m + best.level)) best = c;
  }
  return { withTraffic: best.m, regardless: best.level };
}

/**
 * What each instance was sent in each stretch of each peak, taken to the
 * whole peak and compared with its limit.
 *
 * Counted per instance: calls into a Durable Object by its id, from the
 * Worker or from another object; D1 queries; KV writes and deletes by
 * binding and key; queue sends. Not counted, because the spans do not carry
 * it: which database a D1 query went to and which queue a message went to
 * (see the options), how many messages a sendBatch held (each send counts as
 * one), and which object a WebSocket message was delivered to.
 *
 * The runtime names the object a call goes to when a Worker makes it. When
 * one object calls another it may not, and how the app is written decides
 * (observed on workerd 1.20261203.1, in three builds: of 3,471 calls from
 * shards to their allocator, the first from each shard was named and the
 * rest were not; of 11,209 calls from account objects to one ledger in this
 * repository's own solution, all were named; of 11,207 such calls in a
 * session's build of the same design, one was named, the first of the two
 * made by the only account that called twice). What in the code decides it
 * was not found. An unnamed call is placed in one of two ways.
 *
 * By what it called. The record keeps the method an RPC call asked for. If
 * every named call of that method went to one object, and the runtime's
 * listing says that object is the only one of its class
 * (`options.loneObjects`), the unnamed calls of that method went there too:
 * there is nowhere else in the class for them to go. This is wrong only for
 * an app with two classes that share a method name, one of them a single
 * object, the other never named answering it.
 *
 * Through its caller. The invocation a call was made from belongs to an
 * object whose id is known from the call that started it, and if that object
 * has only ever been seen calling one other, that is where this call went.
 *
 * A call that cannot be placed either way (made from an alarm, whose span
 * names no object; from an object that calls several; a method no named call
 * was seen for; a `fetch`, which every class answers) is reported as
 * unattributed and held against nothing. `peakUnplaced` says when there are
 * enough of them that the check's pass means less than it says.
 */
export function auditPeakThroughput(
  spans: ObservedSpan[],
  windows: PeakWindow[],
  options: PeakAuditOptions = {},
): PeakAudit {
  const engines = new Set(options.workflowServices ?? []);
  const d1Databases = Math.max(1, options.d1Databases ?? 1);
  const queues = Math.max(1, options.queues ?? 1);
  const ordered = [...windows].sort((a, b) => a.startMs - b.startMs);
  // limit id -> instance -> count, per window
  const counts = ordered.map(() => new Map<string, number>());
  const key = (limitId: ThroughputLimitId, instance: string) => `${limitId}\u0000${instance}`;

  // --- Which object each call into a Durable Object went to -----------------
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const isCall = (s: ObservedSpan) => s.name === "durable_object_subrequest";
  /** The call an invocation was started by: the nearest call above a span. Null for a Worker's own spans and an alarm's. */
  const callAbove = (s: ObservedSpan): ObservedSpan | null => {
    let cur = s.parentId ? byId.get(s.parentId) : undefined;
    for (let depth = 0; cur && depth < 64; depth++) {
      if (isCall(cur)) return cur;
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return null;
  };
  // --- The method a call asked for: call > jsRpcSession > jsRpcCall --------
  const rpcBelow = new Map<string, ObservedSpan[]>();
  for (const s of spans) {
    if (!s.parentId || (s.name !== "jsRpcSession" && s.name !== "jsRpcCall")) continue;
    const list = rpcBelow.get(s.parentId);
    if (list) list.push(s);
    else rpcBelow.set(s.parentId, [s]);
  }
  const methodOf = (call: ObservedSpan): string => {
    for (const session of rpcBelow.get(call.spanId) ?? []) {
      if (session.name !== "jsRpcSession") continue;
      for (const asked of rpcBelow.get(session.spanId) ?? []) {
        const method = asked.name === "jsRpcCall" ? attrStr(asked, "jsrpc.method") : "";
        if (method) return method;
      }
    }
    return "";
  };
  const lone = new Set(options.loneObjects ?? []);
  /** Every object each method has been seen answered by, from the calls that are named. */
  const answeredBy = new Map<string, Set<string>>();
  if (lone.size > 0) {
    for (const call of spans) {
      if (!isCall(call)) continue;
      const to = attrStr(call, "objectId");
      const method = to ? methodOf(call) : "";
      if (!method) continue;
      const set = answeredBy.get(method);
      if (set) set.add(to);
      else answeredBy.set(method, new Set([to]));
    }
  }

  /** Every object each object has been seen calling by name. */
  const callees = new Map<string, Set<string>>();
  const target = new Map<string, string | null>();
  const targetOf = (call: ObservedSpan, depth = 0): string | null => {
    const known = target.get(call.spanId);
    if (known !== undefined) return known;
    let found: string | null = attrStr(call, "objectId") || null;
    if (!found && lone.size > 0) {
      const answerers = answeredBy.get(methodOf(call));
      if (answerers?.size === 1) {
        const [only] = answerers;
        if (lone.has(only)) found = only;
      }
    }
    if (!found && depth < 16) {
      const above = callAbove(call);
      const caller = above ? targetOf(above, depth + 1) : null;
      const seen = caller ? callees.get(caller) : undefined;
      if (seen && seen.size === 1) found = [...seen][0];
    }
    target.set(call.spanId, found);
    return found;
  };
  // Named calls first, outermost first, so that a caller is known before the calls it makes are placed.
  const calls = spans.filter(isCall).sort((a, b) => a.startMs - b.startMs);
  for (let pass = 0; pass < 2; pass++) {
    target.clear();
    for (const call of calls) {
      const to = attrStr(call, "objectId");
      if (!to) continue;
      const above = callAbove(call);
      const caller = above ? targetOf(above) : null;
      if (!caller) continue;
      let set = callees.get(caller);
      if (!set) callees.set(caller, (set = new Set()));
      set.add(to);
    }
  }
  target.clear();
  const UNATTRIBUTED = "calls that could not be traced to an object";

  for (const span of spans) {
    let counted: [ThroughputLimitId, string, number] | null = null;
    if (isCall(span)) {
      if (engines.has(span.service)) continue;
      counted = ["do-requests-per-object", targetOf(span) ?? UNATTRIBUTED, 1];
    } else if (span.kind === "d1") {
      counted = [
        "d1-queries-per-database",
        d1Databases > 1 ? `each of ${d1Databases} databases, if queries are spread evenly` : "the database",
        1 / d1Databases,
      ];
    } else if (span.name === "kv_put" || span.name === "kv_delete") {
      const binding = attrStr(span, "cloudflare.binding.name") || "KV";
      counted = ["kv-writes-per-key", `${binding}: ${attrStr(span, "cloudflare.kv.query.keys") || "a key the runtime did not name"}`, 1];
    } else if (span.name === "queue_send" || span.name === "queue_sendBatch") {
      counted = [
        "queue-messages-per-queue",
        queues > 1 ? `each of ${queues} queues, if messages are spread evenly` : "the queue",
        1 / queues,
      ];
    }
    if (!counted) continue;
    const at = ordered.findIndex((w) => span.startMs >= w.startMs && span.startMs < w.endMs);
    if (at < 0) continue;
    const k = key(counted[0], counted[1]);
    counts[at].set(k, (counts[at].get(k) ?? 0) + counted[2]);
  }

  const peakIds = [...new Set(ordered.map((w) => w.peakId))];
  const peaks = peakIds.map((peakId): PeakResult => {
    // Stretches at the same share are one measurement.
    const byFraction = new Map<number, { seconds: number; counts: Map<string, number> }>();
    ordered.forEach((w, i) => {
      if (w.peakId !== peakId) return;
      let entry = byFraction.get(w.fraction);
      if (!entry) byFraction.set(w.fraction, (entry = { seconds: 0, counts: new Map() }));
      entry.seconds += Math.max(0, w.endMs - w.startMs) / 1000;
      for (const [k, n] of counts[i]) entry.counts.set(k, (entry.counts.get(k) ?? 0) + n);
    });
    const runs = [...byFraction.entries()]
      .map(([fraction, e]) => {
        // Everything counted under each limit in the stretch, whichever instance it went to.
        const totals = new Map<string, number>();
        for (const [k, n] of e.counts) {
          const limitId = k.split("\u0000")[0];
          totals.set(limitId, (totals.get(limitId) ?? 0) + n);
        }
        return { fraction, seconds: e.seconds, counts: e.counts, totals };
      })
      .filter((r) => r.seconds > 0 && r.fraction > 0)
      .sort((a, b) => a.fraction - b.fraction);

    const instances = new Set<string>();
    for (const r of runs) for (const k of r.counts.keys()) instances.add(k);
    const rates: InstanceRate[] = [];
    for (const k of instances) {
      const [limitId, instance] = k.split("\u0000") as [ThroughputLimitId, string];
      const measured = runs.map((r) => {
        const count = r.counts.get(k) ?? 0;
        return { fraction: r.fraction, count, perSecond: count / r.seconds };
      });
      const seen: PeakRun[] = runs.map((r, i) => ({
        fraction: r.fraction,
        seconds: r.seconds,
        count: measured[i].count,
        of: r.totals.get(limitId) ?? 0,
      }));
      const atLeast = leastAtPeak(seen);
      // Too few events to fit anything to: all that can be said is the least.
      const sampled = measured.reduce((n, m) => n + m.count, 0) >= ENOUGH_TO_ESTIMATE;
      const { withTraffic, regardless } = sampled ? estimateAtPeak(seen) : { withTraffic: 0, regardless: atLeast };
      rates.push({
        limit: THROUGHPUT_LIMITS[limitId],
        instance,
        measured,
        withTraffic,
        regardless,
        atPeak: withTraffic + regardless,
        atLeast,
      });
    }

    const busiest: InstanceRate[] = [];
    const exceeded: PeakResult["exceeded"] = [];
    const unattributed = rates.find((r) => r.instance === UNATTRIBUTED);
    for (const limitId of Object.keys(THROUGHPUT_LIMITS) as ThroughputLimitId[]) {
      const ofLimit = rates.filter((r) => r.limit.id === limitId && r !== unattributed);
      if (ofLimit.length === 0) continue;
      // The busiest is shown by the plain estimate; what fails is decided by the least it can be.
      busiest.push([...ofLimit].sort((a, b) => b.atPeak - a.atPeak || b.atLeast - a.atLeast)[0]);
      const over = ofLimit.filter((r) => r.atLeast > r.limit.perSecond).sort((a, b) => b.atLeast - a.atLeast || b.atPeak - a.atPeak);
      if (over.length > 0) exceeded.push({ worst: over[0], instances: over.length });
    }
    exceeded.sort((a, b) => b.worst.atLeast / b.worst.limit.perSecond - a.worst.atLeast / a.worst.limit.perSecond);

    const caveats: string[] = [];
    if (runs.length === 0) caveats.push("The peak was not run.");
    if (runs.length === 1) {
      caveats.push(
        `Run at one share of the peak only (${formatShare(runs[0].fraction)}), so everything measured is taken to grow with traffic; whatever levels off is overstated.`,
      );
    }
    if (runs.length === 2) {
      caveats.push(
        "Run at two shares of the peak, which cannot tell a rate that levels off from one that keeps growing; the estimates take the lower reading.",
      );
    }
    if (unattributed && unattributed.atLeast > unattributed.limit.perSecond) {
      caveats.push(
        `About ${formatRate(unattributed.atPeak)} calls a second into Durable Objects at the peak could not be traced to an object (the runtime did not name where they went, and neither what they called nor who made them settles it). If most go to one object it is over its limit; nothing here shows whether they do.`,
      );
    }
    return {
      peakId,
      runs: runs.map(({ fraction, seconds }) => ({ fraction, seconds })),
      busiest,
      exceeded,
      ...(unattributed ? { unattributed } : {}),
      caveats,
    };
  });
  return { peaks };
}

const formatShare = (fraction: number): string => `${Number((fraction * 100).toPrecision(2))}%`;

const formatRate = (perSecond: number): string =>
  perSecond >= 100
    ? Math.round(perSecond).toLocaleString("en-US")
    : perSecond >= 10
      ? perSecond.toFixed(0)
      : Number(perSecond.toPrecision(2)).toString();

/** "one Durable Object (3f9a12c4…) would be sent about 20,000 requests a second, and no fewer than 19,400 … (measured 200 at 1% of the peak, 800 at 4% of the peak)". */
function describeRate(rate: InstanceRate): string {
  const name = /^[0-9a-f]{32,}$/.test(rate.instance) ? `${rate.instance.slice(0, 8)}…` : rate.instance;
  const measured = rate.measured.map((m) => `${formatRate(m.perSecond)} at ${formatShare(m.fraction)} of the peak`).join(", ");
  const top = rate.measured.reduce((most, m) => Math.max(most, m.perSecond), 0);
  const split =
    rate.regardless >= 0.5 && rate.withTraffic > 0
      ? `; ${formatRate(rate.withTraffic)} of it grows with traffic and ${formatRate(rate.regardless)} does not`
      : rate.withTraffic === 0
        ? top >= 0.9 * rate.atPeak
          ? "; it does not grow with traffic"
          : "; it levels off as traffic grows"
        : "";
  return `one ${rate.limit.instance} (${name}) would be sent about ${formatRate(rate.atPeak)} ${rate.limit.unit} a second, and no fewer than ${formatRate(rate.atLeast)} however the counts are read and wherever above the measured rates it might level off (measured ${measured}${split})`;
}

export const PEAK_CHECK_ID = "peak-throughput";

/**
 * What to say beside a pass that does not cover everything: for each stated
 * peak, calls into Durable Objects that could not be placed and that would
 * put an object over its limit if they all went to one. The check does not
 * fail on them, because spread over many objects they are no fault; a result
 * that carries one of these has not shown the design can take the peak.
 */
export function peakUnplaced(audit: PeakAudit, stated: PeakSpec[]): string[] {
  const out: string[] = [];
  for (const peak of stated) {
    const u = audit.peaks.find((p) => p.peakId === peak.id)?.unattributed;
    if (!u || u.atLeast <= u.limit.perSecond) continue;
    out.push(
      `The peak check did not place about ${formatRate(u.atPeak)} calls a second into Durable Objects at the peak (${peak.label}), no fewer than ${formatRate(u.atLeast)}: the runtime's record does not say which object they went to. One object's limit is ${u.limit.perSecond.toLocaleString("en-US")} a second, so a pass here does not show that no object is over it.`,
    );
  }
  return out;
}

/**
 * The audit as a check, for a task that states peaks. A requirement: an app
 * whose design cannot take the traffic it was built for has not passed.
 * A peak the task states and the grader did not run fails the check, so a
 * grader cannot lose the measurement quietly.
 */
export function peakCheck(audit: PeakAudit, stated: PeakSpec[]): CheckResult {
  const failures: string[] = [];
  const summaries: string[] = [];
  for (const peak of stated) {
    const result = audit.peaks.find((p) => p.peakId === peak.id);
    if (!result || result.runs.length === 0) {
      failures.push(`The peak "${peak.label}" was not measured.`);
      continue;
    }
    for (const { worst, instances } of result.exceeded) {
      failures.push(
        `At the peak (${peak.label}) ${describeRate(worst)}; the limit is ${worst.limit.perSecond.toLocaleString("en-US")}${
          instances > 1 ? `, and ${instances - 1} more ${instances - 1 === 1 ? "is" : "are"} over it` : ""
        }. ${worst.limit.consequence} (${worst.limit.source})`,
      );
    }
    const each = result.runs.map((r) => formatShare(r.fraction));
    const shares = each.length > 1 ? `${each.slice(0, -1).join(", ")} and ${each[each.length - 1]}` : each[0];
    summaries.push(
      `${peak.label}, measured at ${shares} of it: ${
        result.busiest.length === 0
          ? "no Durable Object, D1, KV write or queue was used"
          : result.busiest
              .map(
                (b) =>
                  `busiest ${b.limit.instance} about ${formatRate(b.atPeak)} ${b.limit.unit}/s of ${b.limit.perSecond.toLocaleString("en-US")}${
                    // Not failed, and not fine either: say which.
                    b.atPeak > b.limit.perSecond
                      ? ` (over if it goes on growing as measured; not failed, because up to ${each[each.length - 1]} of the peak the counts cannot rule out that it levels off, at no fewer than ${formatRate(b.atLeast)})`
                      : ""
                  }`,
              )
              .join(", ")
      }${result.caveats.length ? ` (${result.caveats.join(" ")})` : ""}`,
    );
  }
  const passed = failures.length === 0;
  return {
    id: PEAK_CHECK_ID,
    name: "No single object, database, key or queue is asked for more than it can take at the stated peak",
    category: "functional",
    passed,
    weight: 3,
    durationMs: 0,
    detail: passed ? summaries.join(" | ") : failures.join(" | "),
  };
}

/** The section of a brief that states the peaks. It names no limit and no product. */
export function renderPeaks(peaks: PeakSpec[]): string {
  return `## Peak traffic

The service must be able to take its busiest moments, not only its monthly volume:

${peaks.map((p) => `- ${p.label}`).join("\n")}

This is checked. The test suite cannot send a production peak at a laptop, so it sends the same mix of traffic at small fractions of these rates, counts from the runtime's records how many requests each piece of the app was sent (each Durable Object, each database, each key, each queue), and works out what each would be sent at the full peak. A piece that would be sent more than Cloudflare documents it can take is a failure, however well the app does in the tests it can run.`;
}
