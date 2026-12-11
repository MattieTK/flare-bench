import { describe, expect, it } from "vitest";
import { renderTaskPrompt, type ObservedSpan } from "@flare-bench/core";
import { createPhaseMeter } from "@flare-bench/eval-harness";
import {
  auditPeakThroughput,
  estimateAtPeak,
  leastAtPeak,
  PEAK_CHECK_ID,
  peakCheck,
  peakUnplaced,
  renderPeaks,
  THROUGHPUT_LIMITS,
  type PeakSpec,
  type PeakWindow,
} from "../packages/core/src/peak-throughput.ts";

let nextId = 0;
const span = (set: Partial<ObservedSpan>): ObservedSpan => ({
  traceId: `t${nextId}`,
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

const PEAK: PeakSpec = { id: "on-sale", label: "20,000 claims a second for one drop" };
const PEAK_RATE = 20_000;
const SECONDS = 10;
/** Three stretches of ten seconds, at 1%, 2% and 4% of the peak, a second apart. */
const windows: PeakWindow[] = [
  { peakId: PEAK.id, fraction: 0.01, startMs: 1_000, endMs: 11_000 },
  { peakId: PEAK.id, fraction: 0.02, startMs: 12_000, endMs: 22_000 },
  { peakId: PEAK.id, fraction: 0.04, startMs: 23_000, endMs: 33_000 },
];

/**
 * The spans an app leaves when driven through both stretches. `perRequest`
 * is called for every request with its number and start time; `perSecond`
 * once for every second of each stretch, for work done by the clock.
 */
function drive(
  perRequest: (n: number, startMs: number) => ObservedSpan[],
  perSecond: (startMs: number) => ObservedSpan[] = () => [],
): ObservedSpan[] {
  const out: ObservedSpan[] = [];
  let n = 0;
  for (const w of windows) {
    const requests = Math.round(PEAK_RATE * w.fraction * SECONDS);
    for (let i = 0; i < requests; i++) {
      out.push(...perRequest(n++, w.startMs + (i * SECONDS * 1000) / requests));
    }
    for (let s = 0; s < SECONDS; s++) out.push(...perSecond(w.startMs + s * 1000 + 500));
  }
  return out;
}

const objectCall = (objectId: string, startMs: number, service = "app") =>
  span({ name: "durable_object_subrequest", kind: "do", startMs, service, attributes: { objectId } });
const d1Query = (startMs: number) => span({ name: "d1_run", kind: "d1", startMs });
const kvPut = (key: string, startMs: number) =>
  span({ name: "kv_put", kind: "kv", startMs, attributes: { "cloudflare.binding.name": "STOCK", "cloudflare.kv.query.keys": key } });
const queueSend = (startMs: number) => span({ name: "queue_send", kind: "queue", startMs });

/** A repeatable stand-in for a hash: which of `n` instances request `i` lands on. */
const scattered = (i: number, n: number): number => {
  let x = (i + 1) * 2654435761;
  x ^= x >>> 15;
  x = Math.imul(x, 2246822519);
  x ^= x >>> 13;
  return (x >>> 0) % n;
};

const only = (spans: ObservedSpan[], options = {}) => {
  const audit = auditPeakThroughput(spans, windows, options);
  expect(audit.peaks).toHaveLength(1);
  return audit.peaks[0];
};

/** Counts over ten seconds at 1%, 2% and 4% of the peak. `all` says the instance got everything that was counted. */
const three = (counts: [number, number, number], all = false) =>
  counts.map((count, i) => ({ fraction: [0.01, 0.02, 0.04][i], seconds: 10, count, ...(all ? { of: count } : {}) }));
/** What something asked at most `level` times a second comes to, when it is half way there at share `halfWay` of the peak. */
const levelling = (level: number, halfWay: number): [number, number, number] =>
  [0.01, 0.02, 0.04].map((f) => Math.round(((level * f) / (halfWay + f)) * 10)) as [number, number, number];

describe("estimateAtPeak", () => {
  it("takes a rate that follows the traffic all the way to the peak", () => {
    const { withTraffic, regardless } = estimateAtPeak(three([2000, 4000, 8000]));
    expect(withTraffic).toBeCloseTo(20_000, 6);
    expect(regardless).toBe(0);
  });

  it("leaves a rate that ignores the traffic where it is", () => {
    const { withTraffic, regardless } = estimateAtPeak(three([640, 640, 640]));
    expect(withTraffic).toBeCloseTo(0, 6);
    expect(regardless).toBeCloseTo(64, 6);
  });

  it("separates the two when a rate is some of each", () => {
    // 50 a second whatever the traffic, and one for every request.
    const { withTraffic, regardless } = estimateAtPeak(three([2500, 4500, 8500]));
    expect(withTraffic).toBeCloseTo(20_000, 3);
    expect(regardless).toBeCloseTo(50, 3);
  });

  it("follows a rate that is levelling off to where it levels, not along a line", () => {
    // 64 shards each asking at most once a second: 48, 55 and 59 a second at these shares.
    const counts = levelling(64, 0.0032);
    expect(counts).toEqual([485, 552, 593]);
    const { withTraffic, regardless } = estimateAtPeak(three(counts));
    expect(withTraffic + regardless).toBeGreaterThan(58);
    expect(withTraffic + regardless).toBeLessThan(75);
    // A line through the first and last of those would say 400.
    // And 256 shards doing the same, which a line would put at 2,800.
    const more = estimateAtPeak(three(levelling(256, 0.0128)));
    expect(more.withTraffic + more.regardless).toBeGreaterThan(220);
    expect(more.withTraffic + more.regardless).toBeLessThan(330);
  });

  it("with one share measured, takes all of it to grow with traffic", () => {
    expect(estimateAtPeak([{ fraction: 0.02, seconds: 10, count: 100 }])).toEqual({ withTraffic: 500, regardless: 0 });
  });

  it("does not let a rate that fell as traffic rose come out negative", () => {
    const { withTraffic, regardless } = estimateAtPeak(three([90, 75, 60]));
    expect(withTraffic).toBe(0);
    expect(regardless).toBeGreaterThan(6);
    expect(regardless).toBeLessThan(9);
  });

  it("does not let a rate that rose faster than traffic have a negative part", () => {
    const { withTraffic, regardless } = estimateAtPeak(three([10, 40, 100]));
    expect(regardless).toBeGreaterThanOrEqual(0);
    expect(withTraffic).toBeGreaterThan(150);
  });
});

describe("leastAtPeak", () => {
  it("is well under the plain estimate even with plenty to count, because growth may level off above what was run", () => {
    // Spread by a hash: the counts could be 4% out either way.
    const hashed = leastAtPeak(three([2000, 4000, 8000]));
    expect(hashed).toBeGreaterThan(5_000);
    expect(hashed).toBeLessThan(8_000);
    // The only instance there is: the counts are what they are.
    const all = leastAtPeak(three([2000, 4000, 8000], true));
    expect(all).toBeGreaterThan(8_000);
    expect(all).toBeLessThan(10_000);
  });

  it("is nothing for something touched once: a key or an object per request", () => {
    expect(leastAtPeak(three([0, 0, 1]))).toBe(0);
    expect(leastAtPeak(three([1, 0, 0]))).toBe(0);
    expect(leastAtPeak(three([1, 1, 1]))).toBe(0);
  });

  it("reads work by the clock as about what it is, whichever side of a tick a stretch ended", () => {
    // Once a second for ten seconds is ten events, or eleven.
    expect(leastAtPeak(three([10, 10, 10], true))).toBeCloseTo(0.88, 6);
    expect(leastAtPeak(three([10, 11, 10], true))).toBeCloseTo(0.978, 6);
    expect(leastAtPeak(three([11, 11, 11], true))).toBeLessThan(1);
    // Twice a second is over one a second however it is cut.
    expect(leastAtPeak(three([20, 20, 20], true))).toBeGreaterThan(1);
    expect(leastAtPeak(three([20, 21, 20]))).toBeGreaterThan(1);
  });

  it("does not call a difference within the noise growth", () => {
    // 100, 105 and 110 are the same rate as far as anyone can tell.
    expect(leastAtPeak(three([100, 105, 110]))).toBeCloseTo(8.8, 1);
  });

  it("is close to the truth for a rate that is levelling off", () => {
    const least = leastAtPeak(three(levelling(64, 0.0032)));
    expect(least).toBeGreaterThan(45);
    expect(least).toBeLessThan(64);
  });

  it("with one share, takes it not to grow at all", () => {
    expect(leastAtPeak([{ fraction: 0.02, seconds: 10, count: 1 }])).toBe(0);
    expect(leastAtPeak([{ fraction: 0.02, seconds: 10, count: 4000 }])).toBeCloseTo(387.25, 1);
  });
});

describe("auditPeakThroughput", () => {
  it("fails a design that sends every request to one object", () => {
    const peak = only(drive((_, at) => [span({ startMs: at }), objectCall("the-drop", at)]));
    expect(peak.exceeded).toHaveLength(1);
    const { worst, instances } = peak.exceeded[0];
    expect(instances).toBe(1);
    expect(worst.limit).toBe(THROUGHPUT_LIMITS["do-requests-per-object"]);
    expect(worst.instance).toBe("the-drop");
    expect(worst.measured.map((m) => Math.round(m.perSecond))).toEqual([200, 400, 800]);
    expect(Math.round(worst.atPeak)).toBe(20_000);
    // It got every call there was, so the counts leave little room: only for levelling off above 4% of the peak.
    expect(worst.atLeast).toBeGreaterThan(8_000);
    expect(peak.runs.map((r) => r.fraction)).toEqual([0.01, 0.02, 0.04]);
  });

  it("passes the same traffic spread over 64 objects, with one more that is asked once a second by each", () => {
    const peak = only(
      drive(
        (n, at) => [span({ startMs: at }), objectCall(`shard-${n % 64}`, at)],
        (at) => Array.from({ length: 64 }, () => objectCall("allocator", at)),
      ),
    );
    expect(peak.exceeded).toEqual([]);
    expect(peak.busiest).toHaveLength(1);
    // A shard: 20,000 / 64. The allocator: 64 a second, at any traffic.
    expect(Math.abs(peak.busiest[0].atPeak - 20_000 / 64)).toBeLessThan(15);
    expect(peak.busiest[0].atLeast).toBeLessThan(peak.busiest[0].atPeak);
    const allocator = auditPeakThroughput(
      drive(
        () => [],
        (at) => Array.from({ length: 64 }, () => objectCall("allocator", at)),
      ),
      windows,
    ).peaks[0].busiest[0];
    expect(allocator.instance).toBe("allocator");
    expect(allocator.withTraffic).toBeCloseTo(0, 6);
    expect(allocator.regardless).toBeCloseTo(64, 6);
  });

  it("fails two shards and says how many are over", () => {
    const peak = only(drive((n, at) => [objectCall(`shard-${n % 2}`, at)]));
    expect(peak.exceeded).toHaveLength(1);
    expect(peak.exceeded[0].instances).toBe(2);
    expect(Math.round(peak.exceeded[0].worst.atPeak)).toBe(10_000);
    expect(peak.exceeded[0].worst.atLeast).toBeGreaterThan(2_500);
    expect(peak.exceeded[0].worst.atLeast).toBeLessThan(10_000);
  });

  it("does not fail sixteen shards, and says they are over on the plain reading", () => {
    // 1,250 a second each if what was measured goes on growing. Requests collected for a
    // couple of milliseconds and sent together would look the same up to 4% of the peak.
    const peak = only(drive((n, at) => [objectCall(`shard-${n % 16}`, at)]));
    expect(peak.exceeded).toEqual([]);
    expect(Math.round(peak.busiest[0].atPeak)).toBe(1250);
    expect(peak.busiest[0].atLeast).toBeLessThan(1000);
    const check = peakCheck({ peaks: [peak] }, [PEAK]);
    expect(check.passed).toBe(true);
    expect(check.detail).toContain("busiest Durable Object about 1,250 requests/s of 1,000");
    expect(check.detail).toContain("over if it goes on growing as measured");
  });

  it("does not fail shards that each ask one object at most once a second, however many shards there are", () => {
    // 256 shards, claims landing on them as a hash would put them. A shard asks the
    // allocator when a claim arrives and it has not asked for a second.
    const asked = new Map<number, number>();
    const peak = only(
      drive((n, at) => {
        const k = scattered(n, 256);
        const out = [objectCall(`shard-${k}`, at)];
        if (at - (asked.get(k) ?? Number.NEGATIVE_INFINITY) >= 1000) {
          asked.set(k, at);
          out.push(objectCall("allocator", at + 1));
        }
        return out;
      }),
    );
    expect(peak.exceeded).toEqual([]);
    const allocator = peak.busiest[0];
    expect(allocator.instance).toBe("allocator");
    // Rising at every share measured, and on its way to 256 a second, not to thousands.
    expect(allocator.measured[0].perSecond).toBeLessThan(allocator.measured[1].perSecond);
    expect(allocator.measured[1].perSecond).toBeLessThan(allocator.measured[2].perSecond);
    expect(allocator.atPeak).toBeGreaterThan(200);
    expect(allocator.atPeak).toBeLessThan(400);
    expect(peakCheck({ peaks: [peak] }, [PEAK]).detail).not.toContain("over if it goes on growing");
  });

  it("gives a design at the limit the benefit of the doubt", () => {
    // Twenty shards is 1,000 a second each, give or take what a hash does.
    const uneven = drive((n, at) => [objectCall(`shard-${(n * 7 + (n % 3)) % 20}`, at)]);
    const peak = only(uneven);
    expect(peak.exceeded).toEqual([]);
    expect(peak.busiest[0].atPeak).toBeGreaterThan(900);
  });

  it("does not hold an object or a key made for one request against the app", () => {
    const peak = only(drive((n, at) => [objectCall(`claim-${n}`, at), kvPut(`claim:${n}`, at)]));
    expect(peak.exceeded).toEqual([]);
    expect(peak.busiest.map((b) => b.atPeak)).toEqual([0, 0]);
  });

  it("fails an object asked on every request that has nothing to hand out, whatever else is sharded", () => {
    // Shards hold the claims; each asks one allocator on every claim.
    const peak = only(drive((n, at) => [objectCall(`shard-${n % 64}`, at), objectCall("allocator", at + 1)]));
    expect(peak.exceeded).toHaveLength(1);
    expect(peak.exceeded[0].worst.instance).toBe("allocator");
    expect(peak.exceeded[0].instances).toBe(1);
  });

  it("fails a KV key written on every request and passes one written once a second", () => {
    const perRequest = only(drive((_, at) => [kvPut("drop:1", at)]));
    expect(perRequest.exceeded[0].worst.limit.id).toBe("kv-writes-per-key");
    expect(perRequest.exceeded[0].worst.instance).toBe("STOCK: drop:1");
    expect(Math.round(perRequest.exceeded[0].worst.atPeak)).toBe(20_000);

    const byTheClock = only(
      drive(
        () => [],
        (at) => [kvPut("drop:1", at)],
      ),
    );
    expect(byTheClock.exceeded).toEqual([]);
    expect(byTheClock.busiest[0].atPeak).toBeCloseTo(1, 6);

    const twiceASecond = only(
      drive(
        () => [],
        (at) => [kvPut("drop:1", at), kvPut("drop:1", at + 250)],
      ),
    );
    expect(twiceASecond.exceeded).toHaveLength(1);
    expect(twiceASecond.exceeded[0].worst.withTraffic).toBe(0);

    const aKeyEach = only(drive((n, at) => [kvPut(`claim:${n}`, at)]));
    expect(aKeyEach.exceeded).toEqual([]);
  });

  it("fails a D1 query on every request, and spreads queries over the databases declared", () => {
    const spans = drive((_, at) => [d1Query(at)]);
    const one = only(spans);
    expect(one.exceeded[0].worst.limit.id).toBe("d1-queries-per-database");
    expect(one.exceeded[0].worst.instance).toBe("the database");
    expect(Math.round(one.exceeded[0].worst.atPeak)).toBe(20_000);

    const four = only(spans, { d1Databases: 4 });
    expect(Math.round(four.exceeded[0].worst.atPeak)).toBe(5000);
    expect(four.exceeded[0].worst.instance).toBe("each of 4 databases, if queries are spread evenly");
    const thirtyTwo = only(spans, { d1Databases: 32 });
    expect(thirtyTwo.exceeded).toEqual([]);
    expect(Math.round(thirtyTwo.busiest[0].atPeak)).toBe(625);
  });

  it("fails a queue sent a message on every request", () => {
    const peak = only(drive((_, at) => [queueSend(at)]));
    expect(peak.exceeded[0].worst.limit.id).toBe("queue-messages-per-queue");
    expect(only(drive((_, at) => [queueSend(at)]), { queues: 8 }).exceeded).toEqual([]);
  });

  it("reports every limit broken, worst first", () => {
    const peak = only(drive((_, at) => [objectCall("one", at), kvPut("k", at), queueSend(at)]));
    expect(peak.exceeded.map((e) => e.worst.limit.id)).toEqual([
      "kv-writes-per-key",
      "do-requests-per-object",
      "queue-messages-per-queue",
    ]);
  });

  describe("calls the runtime records without the object's id", () => {
    /** A claim as recorded: the Worker's call into a shard (named), and inside it the shard's call to its allocator. */
    const claim = (shard: string, at: number, allocator: string | null): ObservedSpan[] => {
      const request = span({ startMs: at });
      const toShard = span({ name: "durable_object_subrequest", kind: "do", startMs: at, traceId: request.traceId, parentId: request.spanId, attributes: { objectId: shard } });
      const handler = span({ name: "jsrpc", kind: "jsrpc", startMs: at, traceId: request.traceId, parentId: toShard.spanId });
      const toAllocator = span({
        name: "durable_object_subrequest",
        kind: "do",
        startMs: at + 1,
        traceId: request.traceId,
        parentId: handler.spanId,
        attributes: allocator ? { objectId: allocator } : null,
      });
      return [request, toShard, handler, toAllocator];
    };

    it("places an unnamed call with the one object its caller has been seen calling", () => {
      // Each shard names the allocator once, before the stretches, and never again.
      const introductions = Array.from({ length: 64 }, (_, k) => claim(`shard-${k}`, 10 + k, "allocator")).flat();
      const peak = only([...introductions, ...drive((n, at) => claim(`shard-${n % 64}`, at, null))]);
      expect(peak.exceeded).toHaveLength(1);
      expect(peak.exceeded[0].worst.instance).toBe("allocator");
      expect(Math.round(peak.exceeded[0].worst.atPeak)).toBe(20_000);
      expect(peak.unattributed).toBeUndefined();
    });

    it("holds against nothing a call whose caller has been seen calling two objects", () => {
      const introductions = Array.from({ length: 64 }, (_, k) => [
        ...claim(`shard-${k}`, 10 + k, "allocator-a"),
        ...claim(`shard-${k}`, 100 + k, "allocator-b"),
      ]).flat();
      const peak = only([...introductions, ...drive((n, at) => claim(`shard-${n % 64}`, at, null))]);
      expect(peak.exceeded).toEqual([]);
      expect(Math.round(peak.unattributed!.atPeak)).toBe(20_000);
      expect(peak.caveats.join(" ")).toMatch(/could not be traced to an object/);
      expect(peakCheck({ peaks: [peak] }, [PEAK]).passed).toBe(true);
      expect(peakCheck({ peaks: [peak] }, [PEAK]).detail).toMatch(/could not be traced/);
    });

    it("holds against nothing a call made from an alarm, and says so only when there are enough to matter", () => {
      const alarmCall = (at: number) => {
        const alarm = span({ name: "alarm", kind: "scheduled", startMs: at });
        return [alarm, span({ name: "durable_object_subrequest", kind: "do", startMs: at, traceId: alarm.traceId, parentId: alarm.spanId })];
      };
      const peak = only(
        drive(
          (n, at) => [objectCall(`shard-${n % 64}`, at)],
          (at) => Array.from({ length: 128 }, () => alarmCall(at)).flat(),
        ),
      );
      expect(peak.exceeded).toEqual([]);
      expect(peak.unattributed!.regardless).toBeCloseTo(128, 6);
      expect(peak.caveats).toEqual([]);
      expect(peak.busiest[0].instance).toMatch(/^shard-/);
    });
  });

  describe("calls placed by what they called", () => {
    /**
     * A request to an account nobody has used yet, as recorded: the Worker's
     * call into the account's object (named), and inside it the account's
     * call to the old ledger for what it holds, with the method it asked for.
     */
    const firstUse = (account: string, at: number, ledger: string | null, method = "dump"): ObservedSpan[] => {
      const request = span({ startMs: at });
      const t = { traceId: request.traceId };
      const toAccount = span({ ...t, name: "durable_object_subrequest", kind: "do", startMs: at, parentId: request.spanId, attributes: { objectId: account } });
      const handler = span({ ...t, name: "jsrpc", kind: "jsrpc", startMs: at, parentId: toAccount.spanId });
      const toLedger = span({ ...t, name: "durable_object_subrequest", kind: "do", startMs: at + 1, parentId: handler.spanId, attributes: ledger ? { objectId: ledger } : null });
      const session = span({ ...t, name: "jsRpcSession", kind: "span", startMs: at + 1, parentId: toLedger.spanId });
      const asked = span({ ...t, name: "jsRpcCall", kind: "span", startMs: at + 1, parentId: session.spanId, attributes: { "jsrpc.method": method, "jsrpc.target_kind": "fetcher" } });
      return [request, toAccount, handler, toLedger, session, asked];
    };
    /** Every request is to an account of its own, and none of their calls to the ledger is named. */
    const lazy = (method = "dump") => drive((n, at) => firstUse(`account-${n}`, at, null, method));

    it("places an unnamed call with a lone object when every named call of its method went there", () => {
      // One call in the whole run says where `dump` is answered.
      const peak = only([...firstUse("account-early", 10, "ledger"), ...lazy()], { loneObjects: ["ledger"] });
      expect(peak.exceeded).toHaveLength(1);
      expect(peak.exceeded[0].worst.instance).toBe("ledger");
      expect(Math.round(peak.exceeded[0].worst.atPeak)).toBe(20_000);
      expect(peak.unattributed).toBeUndefined();
      const check = peakCheck({ peaks: [peak] }, [PEAK]);
      expect(check.passed).toBe(false);
      expect(peakUnplaced({ peaks: [peak] }, [PEAK])).toEqual([]);
    });

    it("places nothing this way without the listing, passes, and says the pass has a hole in it", () => {
      const peak = only([...firstUse("account-early", 10, "ledger"), ...lazy()]);
      expect(peak.exceeded).toEqual([]);
      expect(Math.round(peak.unattributed!.atPeak)).toBe(20_000);
      expect(peakCheck({ peaks: [peak] }, [PEAK]).passed).toBe(true);
      const said = peakUnplaced({ peaks: [peak] }, [PEAK]);
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/did not place about 20,000 calls a second/);
      expect(said[0]).toMatch(/does not show that no object is over it/);
    });

    it("does not place it with an object that is one of several in its class", () => {
      // The one named call went to a shard; nothing says the others went to the same one.
      const peak = only([...firstUse("account-early", 10, "shard-7"), ...lazy()], { loneObjects: ["somewhere-else"] });
      expect(peak.exceeded).toEqual([]);
      expect(Math.round(peak.unattributed!.atPeak)).toBe(20_000);
    });

    it("does not place it when the method has been seen answered by two objects", () => {
      const peak = only([...firstUse("account-a", 10, "ledger"), ...firstUse("account-b", 20, "archive"), ...lazy()], {
        loneObjects: ["ledger", "archive"],
      });
      expect(peak.exceeded).toEqual([]);
      expect(Math.round(peak.unattributed!.atPeak)).toBe(20_000);
    });

    it("does not place a call of a method no named call was seen for", () => {
      const peak = only([...firstUse("account-early", 10, "ledger", "summary"), ...lazy()], { loneObjects: ["ledger"] });
      expect(peak.exceeded).toEqual([]);
      expect(Math.round(peak.unattributed!.atPeak)).toBe(20_000);
    });

    it("says nothing of unplaced calls too few to put an object over its limit", () => {
      // One request in fifty is a first use.
      const peak = only(drive((n, at) => (n % 50 === 0 ? firstUse(`account-${n}`, at, null) : [objectCall(`account-${n}`, at)])));
      expect(Math.round(peak.unattributed!.atPeak)).toBe(400);
      expect(peakUnplaced({ peaks: [peak] }, [PEAK])).toEqual([]);
    });

    it("says nothing of a peak the task does not state", () => {
      const peak = only(lazy());
      expect(peakUnplaced({ peaks: [peak] }, [{ id: "another", label: "another peak" }])).toEqual([]);
    });
  });

  it("ignores a Workflows engine's objects and anything outside the stretches", () => {
    const peak = only([
      ...drive((_, at) => [objectCall("engine", at, "wf-engine")]),
      // Setup, before the first stretch, and the gap between the two.
      ...Array.from({ length: 5000 }, (_, i) => objectCall("setup", i % 900)),
      ...Array.from({ length: 5000 }, () => objectCall("between", 11_500)),
    ], { workflowServices: ["wf-engine"] });
    expect(peak.busiest).toEqual([]);
    expect(peak.exceeded).toEqual([]);
  });

  it("treats stretches at the same share as one measurement and keeps peaks apart", () => {
    const again: PeakWindow[] = [
      ...windows,
      { peakId: PEAK.id, fraction: 0.01, startMs: 40_000, endMs: 50_000 },
      { peakId: "sold-out", fraction: 0.02, startMs: 60_000, endMs: 70_000 },
    ];
    const spans = [
      ...drive((_, at) => [objectCall("a", at)]),
      ...Array.from({ length: 2000 }, (_, i) => objectCall("a", 40_000 + i * 5)),
      ...Array.from({ length: 100 }, (_, i) => objectCall("b", 60_000 + i * 100)),
    ];
    const audit = auditPeakThroughput(spans, again);
    expect(audit.peaks.map((p) => p.peakId)).toEqual([PEAK.id, "sold-out"]);
    expect(audit.peaks[0].runs).toEqual([
      { fraction: 0.01, seconds: 20 },
      { fraction: 0.02, seconds: 10 },
      { fraction: 0.04, seconds: 10 },
    ]);
    expect(Math.round(audit.peaks[0].busiest[0].atPeak)).toBe(20_000);
    // One share only: ten a second at 2% is taken to be 500 at the peak, and the result says so.
    expect(Math.round(audit.peaks[1].busiest[0].atPeak)).toBe(500);
    expect(audit.peaks[1].caveats.join(" ")).toMatch(/one share/);
    expect(audit.peaks[0].caveats).toEqual([]);
  });

  it("says so when a peak was run at two shares, which cannot tell levelling off from growing", () => {
    const two = windows.filter((w) => w.fraction !== 0.02);
    const spans = drive((_, at) => [objectCall("a", at)]);
    const peak = auditPeakThroughput(spans, two).peaks[0];
    expect(peak.caveats.join(" ")).toMatch(/two shares/);
    expect(peak.exceeded).toHaveLength(1);
  });
});

describe("peakCheck", () => {
  it("passes with the busiest of each kind in its detail", () => {
    const audit = auditPeakThroughput(
      drive((n, at) => [objectCall(`shard-${n % 64}`, at)]),
      windows,
    );
    const check = peakCheck(audit, [PEAK]);
    expect(check).toMatchObject({ id: PEAK_CHECK_ID, passed: true, category: "functional" });
    expect(check.detail).toMatch(/busiest Durable Object about 31\d requests\/s of 1,000/);
    expect(check.detail).toContain("measured at 1%, 2% and 4% of it");
  });

  it("fails with the figure, how it was measured, the limit and where the limit is written", () => {
    const audit = auditPeakThroughput(
      drive((_, at) => [objectCall("3f9a12c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2", at)]),
      windows,
    );
    const check = peakCheck(audit, [PEAK]);
    expect(check.passed).toBe(false);
    expect(check.detail).toMatch(
      /one Durable Object \(3f9a12c4…\) would be sent about 20,000 requests a second, and no fewer than 8,\d{3} however the counts are read and wherever above the measured rates it might level off/,
    );
    expect(check.detail).toContain("200 at 1% of the peak, 400 at 2% of the peak, 800 at 4% of the peak");
    expect(check.detail).toContain("the limit is 1,000");
    expect(check.detail).toContain("https://developers.cloudflare.com/durable-objects/platform/limits/");
  });

  it("says what part of a rate is by the clock", () => {
    const audit = auditPeakThroughput(
      drive(
        (_, at) => [objectCall("hub", at)],
        (at) => Array.from({ length: 50 }, () => objectCall("hub", at)),
      ),
      windows,
    );
    expect(peakCheck(audit, [PEAK]).detail).toContain("20,000 of it grows with traffic and 50 does not");
  });

  it("fails when a peak the task states was never run", () => {
    const check = peakCheck({ peaks: [] }, [PEAK]);
    expect(check.passed).toBe(false);
    expect(check.detail).toContain("was not measured");
  });

  it("passes an app that used nothing with a limit of its own", () => {
    const check = peakCheck(auditPeakThroughput(drive((_, at) => [span({ startMs: at })]), windows), [PEAK]);
    expect(check.passed).toBe(true);
    expect(check.detail).toContain("no Durable Object, D1, KV write or queue was used");
  });
});

describe("the brief", () => {
  it("states the peaks and how they are checked, and names no limit", () => {
    const text = renderPeaks([PEAK, { id: "sold-out", label: "the same after the last unit has gone" }]);
    expect(text).toContain("- 20,000 claims a second for one drop");
    expect(text).toContain("- the same after the last unit has gone");
    for (const limit of Object.values(THROUGHPUT_LIMITS)) {
      expect(text).not.toContain(`${limit.perSecond.toLocaleString("en-US")} ${limit.unit}`);
    }
    expect(text).not.toMatch(/shard|1,000 requests/i);
  });

  it("is part of a task's prompt only when the task states a peak", () => {
    const base = { prompt: "Build it.", scale: { description: "x", phases: [] } };
    expect(renderTaskPrompt(base)).not.toContain("Peak traffic");
    expect(renderTaskPrompt({ ...base, scale: { ...base.scale, peaks: [PEAK] } })).toContain("## Peak traffic");
  });
});

describe("the meter", () => {
  it("records a stretch of a peak with its share, once", () => {
    const meter = createPhaseMeter();
    const end = meter.peak("on-sale", 0.01);
    end();
    end();
    meter.peak("on-sale", 0.04)();
    // The traffic could only be sent at three quarters of the intended rate.
    meter.peak("sold-out", 0.04)(0.03);
    expect(meter.peaks.map((p) => [p.peakId, p.fraction])).toEqual([
      ["on-sale", 0.01],
      ["on-sale", 0.04],
      ["sold-out", 0.03],
    ]);
    for (const p of meter.peaks) expect(p.endMs).toBeGreaterThan(p.startMs);
    expect(meter.windows).toEqual([]);
  });
});
