import { describe, expect, it } from "vitest";
import {
  describeStanding,
  measureStanding,
  projectEfficiency,
  SECONDS_PER_MONTH,
  STANDING_NOISE,
  STANDING_PHASE_ID,
  type ObservedSpan,
  type ScaleProfile,
  type StandingWindow,
} from "@flare-bench/core";
import { createPhaseMeter, waitForClearOfMinute } from "../packages/eval-harness/src/usage-meter.ts";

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

function write(traceId: string, parentId: string, startMs: number, rows: number): ObservedSpan[] {
  return Array.from({ length: rows }, () =>
    span({
      traceId,
      parentId,
      startMs,
      name: "durable_object_storage_exec",
      kind: "do",
      attributes: { "db.query.text": "UPDATE t SET n = ?", "cloudflare.durable_object.response.rows_written": 1 },
    }),
  );
}

/** An alarm run that writes `rows` rows: the root of its own trace, and nothing in it says which object rang. */
function alarm(traceId: string, startMs: number, rows: number): ObservedSpan[] {
  const root = span({ traceId, startMs, name: "alarm", kind: "scheduled", durationMs: 2 });
  return [root, ...write(traceId, root.spanId, startMs, rows)];
}

/** A run of the Worker's scheduled handler that calls `calls` objects. */
function cron(traceId: string, startMs: number, calls: number): ObservedSpan[] {
  const root = span({ traceId, startMs, name: "scheduled", kind: "scheduled", durationMs: 5 });
  const made = Array.from({ length: calls }, (_, i) =>
    span({ traceId, startMs, parentId: root.spanId, name: "durable_object_subrequest", kind: "do", attributes: { objectId: `o${i}` } }),
  );
  return [root, ...made];
}

/** A request somebody made: the grader reading a feed while the things rest. */
function request(traceId: string, startMs: number): ObservedSpan[] {
  const root = span({ traceId, startMs });
  return [root, span({ traceId, startMs, parentId: root.spanId, name: "durable_object_subrequest", kind: "do", attributes: { objectId: "feed" } })];
}

// A stretch begins five seconds into a minute, so each holds one minute's start.
const T0 = Date.parse("2026-12-10T12:00:05Z");
const at = (seconds: number) => T0 + seconds * 1000;
const few: StandingWindow = { population: 20, startMs: at(0), endMs: at(60) };
const many: StandingWindow = { population: 320, startMs: at(70), endMs: at(130) };
const fires = { few: at(55), many: at(115) };

/** `things` objects, each with an alarm that rings every `everySeconds` and writes a row. */
function eachThing(window: StandingWindow, everySeconds: number, label: string): ObservedSpan[] {
  const out: ObservedSpan[] = [];
  const seconds = (window.endMs - window.startMs) / 1000;
  for (let thing = 0; thing < window.population; thing++) {
    // Each has its own phase, as timers set at different moments do.
    const phase = ((thing * 37) % 100) / 100;
    for (let t = phase * everySeconds; t < seconds; t += everySeconds) {
      out.push(...alarm(`${label}-${thing}-${t}`, window.startMs + t * 1000, 1));
    }
  }
  return out;
}

const profile: ScaleProfile = {
  description: "40,000 accounts with a recurring award",
  phases: [],
  standing: { label: "accounts with a recurring award", count: 40_000 },
};
const bill = (spans: ObservedSpan[], windows = [few, many]) => {
  const standing = measureStanding(spans, windows);
  return { standing, report: projectEfficiency(profile, [], undefined, undefined, standing) };
};
const line = (report: ReturnType<typeof projectEfficiency>) => report.phases.find((p) => p.phaseId === STANDING_PHASE_ID);

describe("measureStanding", () => {
  it("bills nothing to things that do nothing, whatever the app's own trigger does each minute", () => {
    const spans = [...cron("c1", fires.few, 1), ...cron("c2", fires.many, 1)];
    const { standing, report } = bill(spans);
    expect(standing.basis).toBe("difference");
    expect(standing.low).toMatchObject({ population: 20, seconds: 60, runs: 1, mostCalls: 1 });
    expect(standing.high).toMatchObject({ population: 320, seconds: 60, runs: 1, mostCalls: 1 });
    expect(standing.runs).toBe(0);
    expect(Object.values(standing.counters).every((v) => v === 0)).toBe(true);
    expect(line(report)).toMatchObject({ monthlyUsd: 0, ops: 300, opsPerMonth: 40_000 });
    expect(report.unmeasuredPhases).toEqual([]);
    expect(report.findings).toEqual([]);
  });

  it("bills an alarm every second on each thing for every thing the brief has, all month", () => {
    const spans = [...eachThing(few, 1, "f"), ...eachThing(many, 1, "m"), ...cron("c1", fires.few, 1), ...cron("c2", fires.many, 1)];
    const { standing, report } = bill(spans);
    // 300 things added, each ringing 60 times in the stretch and writing a row.
    expect(standing.runs).toBe(18_000);
    expect(standing.counters.doRequests).toBe(18_000);
    expect(standing.counters.doRowsWritten).toBe(18_000);
    expect(standing.thingSeconds).toBe(300 * 60);
    // The trigger did the same in both and is in nobody's line.
    expect(standing.counters.workerRequests).toBe(0);
    // One alarm a second for 40,000 accounts is 104 billion a month.
    const perMonth = 40_000 * SECONDS_PER_MONTH;
    expect(perMonth).toBe(103_680_000_000);
    const cost = line(report)!;
    // $0.15 a million requests and $1 a million rows written, before active time.
    expect(cost.monthlyUsd).toBeGreaterThan(perMonth * (0.15 + 1) / 1e6);
    expect(cost.monthlyUsd).toBeLessThan(perMonth * (0.15 + 1) / 1e6 * 1.2);
    const finding = report.findings.find((f) => f.id === "work-at-rest")!;
    expect(finding.severity).toBe("high");
    expect(finding.monthlyUsd).toBe(cost.monthlyUsd);
    expect(finding.evidence).toContain("a run about every 1 s for each of them");
    expect(finding.evidence).toContain("The brief has 40,000");
  });

  it("sees a timer that rings once a minute on each thing", () => {
    const spans = [...eachThing(few, 60, "f"), ...eachThing(many, 60, "m")];
    const { standing } = bill(spans);
    expect(standing.runs).toBe(300);
    expect(standing.counters.doRowsWritten).toBe(300);
  });

  it("does not count what was asked for while the things rested", () => {
    const reads = (window: StandingWindow, n: number, label: string) =>
      Array.from({ length: n }, (_, i) => request(`${label}${i}`, window.startMs + i * 100)).flat();
    // The grader read the feed 240 times in one stretch and 420 in the other.
    const { standing } = bill([...reads(few, 240, "a"), ...reads(many, 420, "b")]);
    expect(Object.values(standing.counters).every((v) => v === 0)).toBe(true);
    expect(standing.high?.runs).toBe(0);
  });

  it("takes a timer of the app's own, caught once more in one stretch than the other, for the same timer", () => {
    // A flush every ten seconds that writes 50 rows: six runs fall in one stretch and seven in the other.
    const flush = (window: StandingWindow, runs: number, label: string) =>
      Array.from({ length: runs }, (_, i) => alarm(`${label}${i}`, window.startMs + 1_000 + i * 9_000, 50)).flat();
    const { standing, report } = bill([...flush(few, 6, "a"), ...flush(many, 7, "b")]);
    // Fifty rows, multiplied up, would have been $288 a month of somebody else's doing.
    expect(standing.counters.doRowsWritten).toBe(0);
    expect(standing.runs).toBe(0);
    expect(line(report)!.monthlyUsd).toBe(0);
  });

  it("bills what each run of the same timer does more of when there are more things", () => {
    // A sweep that calls every account each minute.
    const { standing, report } = bill([...cron("c1", fires.few, 20), ...cron("c2", fires.many, 320)]);
    expect(standing.runs).toBe(0);
    expect(standing.counters.doRequests).toBe(300);
    expect(standing.low?.mostCalls).toBe(20);
    expect(standing.high?.mostCalls).toBe(320);
    // A call a minute to each of 40,000 accounts: 1.73 billion requests a month, and the time the objects are awake for them.
    const requests = (40_000 * 43_200 * 0.15) / 1e6;
    expect(line(report)!.monthlyUsd).toBeGreaterThan(requests);
    expect(line(report)!.monthlyUsd).toBeLessThan(requests * 1.05);
    const limit = report.findings.find((f) => f.id === "calls-every-thing")!;
    expect(limit.evidence).toContain("At 40,000 that is about 40,000");
    expect(limit.evidence).toContain("an invocation may make 10,000");
    expect(limit.severity).toBe("medium");
  });

  it("says nothing of calls from one invocation that would still fit at the brief's size", () => {
    const small: ScaleProfile = { ...profile, standing: { label: "tenants", count: 5_000 } };
    const standing = measureStanding([...cron("c1", fires.few, 20), ...cron("c2", fires.many, 320)], [few, many]);
    const report = projectEfficiency(small, [], undefined, undefined, standing);
    expect(report.findings.map((f) => f.id)).toEqual(["work-at-rest"]);
  });

  it("leaves out a difference too small to be the things' doing", () => {
    const floor = STANDING_NOISE * 300;
    // One alarm, in the larger stretch only, that writes fewer rows than a tenth of the things added.
    const under = bill([...alarm("stray", at(100), floor - 1)]);
    expect(under.standing.counters.doRowsWritten).toBe(0);
    expect(under.standing.counters.doRequests).toBe(0);
    expect(line(under.report)!.monthlyUsd).toBe(0);
    // At the floor it is counted, and that is the limit of what this can tell apart.
    const over = bill([...alarm("stray", at(100), floor)]);
    expect(over.standing.counters.doRowsWritten).toBe(floor);
  });

  it("ignores what ran only while there were fewer things", () => {
    // Left over from before the stretches, and finished by the second.
    const { standing } = bill([...eachThing({ ...few, population: 5 }, 1, "old")]);
    expect(standing.runs).toBe(0);
    expect(Object.values(standing.counters).every((v) => v === 0)).toBe(true);
  });

  it("reads a shorter stretch as if it had been as long as the other", () => {
    const half: StandingWindow = { population: 20, startMs: at(0), endMs: at(30) };
    const spans = [...eachThing(half, 1, "f"), ...eachThing(many, 1, "m")];
    const { standing } = bill(spans, [half, many]);
    // 20 things for 30 s is 600 runs, read as 1,200; 320 for 60 s is 19,200.
    expect(standing.runs).toBe(18_000);
  });

  it("compares the stretch with the fewest things and the one with the most, in whatever order they were held", () => {
    const middle: StandingWindow = { population: 100, startMs: at(140), endMs: at(200) };
    const spans = [...eachThing(few, 1, "f"), ...eachThing(many, 1, "m"), ...eachThing(middle, 1, "x")];
    const standing = measureStanding(spans, [many, middle, few]);
    expect(standing.low?.population).toBe(20);
    expect(standing.high?.population).toBe(320);
    expect(standing.runs).toBe(18_000);
  });

  it("can say nothing from one stretch, or from two with the same number at rest, and the bill is then incomplete", () => {
    const one = measureStanding(eachThing(many, 1, "m"), [many]);
    expect(one.basis).toBe("none");
    expect(one.low?.runs).toBe(19_200);
    const same = measureStanding([], [few, { ...many, population: 20 }]);
    expect(same.basis).toBe("none");
    expect(measureStanding([], []).basis).toBe("none");
    for (const standing of [one, same, undefined]) {
      const report = projectEfficiency(profile, [], undefined, undefined, standing);
      expect(report.unmeasuredPhases).toEqual([STANDING_PHASE_ID]);
      expect(line(report)).toBeUndefined();
    }
  });

  it("is put in one line for the log, whatever it found", () => {
    const standing = measureStanding([...eachThing(few, 1, "f"), ...eachThing(many, 1, "m")], [few, many]);
    const report = projectEfficiency(profile, [], undefined, undefined, standing);
    const said = describeStanding(profile.standing!, standing, line(report)?.monthlyUsd);
    expect(said).toContain("At rest: 20 accounts with a recurring award for 60 s, then 320 for 60 s.");
    expect(said).toContain("Scheduled runs: 1,200, then 19,200.");
    expect(said).toContain("The 300 added account for 18,000 scheduled runs");
    expect(said).toMatch(/For 40,000, all month: \$[\d,]+\.\d\d\.$/);
    const quiet = measureStanding([], [few, many]);
    expect(describeStanding(profile.standing!, quiet, 0)).toContain("The 300 added account for nothing. For 40,000, all month: $0.00.");
    expect(describeStanding(profile.standing!, undefined, undefined)).toContain("not measured");
  });

  it("is not asked for by a profile that names no standing things", () => {
    const report = projectEfficiency({ description: "x", phases: [] }, []);
    expect(report.unmeasuredPhases).toEqual([]);
    expect(report.phases).toEqual([]);
  });
});

describe("a stretch at rest", () => {
  it("begins clear of the start of a minute, so that every stretch of a minute holds one cron fire", () => {
    const minute = Date.parse("2026-12-10T12:00:00Z");
    expect(waitForClearOfMinute(minute)).toBe(2_000);
    expect(waitForClearOfMinute(minute + 500)).toBe(1_500);
    expect(waitForClearOfMinute(minute + 2_000)).toBe(0);
    expect(waitForClearOfMinute(minute + 30_000)).toBe(0);
    expect(waitForClearOfMinute(minute + 58_000)).toBe(0);
    // Too near the next one: wait past it.
    expect(waitForClearOfMinute(minute + 59_000)).toBe(3_000);
    expect(waitForClearOfMinute(minute + 59_999)).toBe(2_001);
    for (let ms = 0; ms < 60_000; ms += 137) {
      const start = minute + ms + waitForClearOfMinute(minute + ms);
      const into = start % 60_000;
      expect(into).toBeGreaterThanOrEqual(2_000);
      expect(into).toBeLessThanOrEqual(58_000);
      // One minute's start inside, and not within two seconds of either end.
      const boundary = Math.ceil(start / 60_000) * 60_000;
      expect(boundary - start).toBeGreaterThanOrEqual(2_000);
      expect(start + 60_000 - boundary).toBeGreaterThanOrEqual(2_000);
    }
  });

  it("is recorded with how many things were at rest", async () => {
    const meter = createPhaseMeter();
    const before = Date.now();
    await meter.rest(20, { seconds: 0.05, settleMs: 0 });
    await meter.rest(320, { seconds: 0.05, settleMs: 0 });
    expect(meter.rests.map((r) => r.population)).toEqual([20, 320]);
    for (const r of meter.rests) {
      expect(r.endMs - r.startMs).toBe(50);
      expect(r.startMs).toBeGreaterThanOrEqual(before);
    }
    expect(meter.rests[1].startMs).toBeGreaterThanOrEqual(meter.rests[0].endMs);
  }, 10_000);
});
