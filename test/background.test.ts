import { describe, expect, it } from "vitest";
import {
  describeDesign,
  describeTimer,
  fingerprintDesign,
  measureBackground,
  splitScheduled,
  type ObservedSpan,
} from "@flare-bench/core";
import { DEFAULT_MAX_IN_FLIGHT, pacedCount, runPaced } from "../packages/eval-harness/src/paced.ts";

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

/** A request that reaches a Durable Object and writes `rows` rows. */
function request(traceId: string, startMs: number, rows = 2): ObservedSpan[] {
  const root = span({ traceId, startMs, name: "POST" });
  const call = span({ traceId, startMs, parentId: root.spanId, name: "durable_object_subrequest", kind: "do", attributes: { objectId: "o" } });
  return [root, call, ...write(traceId, call.spanId, startMs, rows)];
}

function write(traceId: string, parentId: string, startMs: number, rows: number): ObservedSpan[] {
  return Array.from({ length: rows }, () =>
    span({
      traceId,
      parentId,
      startMs,
      name: "durable_object_storage_exec",
      kind: "do",
      attributes: { "db.query.text": "INSERT INTO totals VALUES (?)", "cloudflare.durable_object.response.rows_written": 1 },
    }),
  );
}

/** An alarm run that writes `rows` rows, as the runtime records one: the root of its own trace. */
function alarm(traceId: string, startMs: number, rows: number, service = "app"): ObservedSpan[] {
  const root = span({ traceId, startMs, name: "alarm", kind: "scheduled", service, durationMs: 20 });
  return [root, ...write(traceId, root.spanId, startMs + 1, rows)];
}

const setAlarm = (traceId: string, startMs: number, forMs: number) =>
  span({
    traceId,
    startMs,
    parentId: "x",
    name: "durable_object_storage_setAlarm",
    kind: "do",
    attributes: { "cloudflare.durable_object.alarm.scheduled_time": new Date(forMs).toISOString() },
  });

const T0 = Date.parse("2026-12-09T08:00:00Z");
const at = (seconds: number) => T0 + seconds * 1000;
const steady = { startMs: at(0), endMs: at(240) };

describe("splitScheduled", () => {
  it("takes each alarm run and all its work out of what requests did", () => {
    const spans = [...request("r1", at(1)), ...alarm("a1", at(2), 5), ...request("r2", at(3))];
    const { foreground, runs } = splitScheduled(spans);
    expect(runs).toHaveLength(1);
    expect(runs[0].spans).toHaveLength(6);
    expect(foreground).toHaveLength(8);
    expect(foreground.some((s) => s.traceId === "a1")).toBe(false);
  });

  it("leaves a Workflows engine's alarms where they were", () => {
    const spans = [...alarm("a1", at(2), 5, "engine"), ...alarm("a2", at(3), 5)];
    const { foreground, runs } = splitScheduled(spans, { workflowServices: ["engine"] });
    expect(runs.map((r) => r.root.traceId)).toEqual(["a2"]);
    expect(foreground).toHaveLength(6);
  });
});

describe("measureBackground", () => {
  it("charges every run after the first with the traffic since the run before it", () => {
    // The first run clears what the burst left: 10,000 rows. It is not steady-state work.
    const spans = [
      ...alarm("burst", at(-30), 400),
      ...alarm("a1", at(60), 10_000),
      ...alarm("a2", at(120), 2100),
      ...alarm("a3", at(180), 2050),
      ...alarm("a4", at(239), 2150),
      setAlarm("r", at(239), at(299)),
    ];
    const b = measureBackground(spans, steady);
    expect(b).toMatchObject({
      basis: "cadence",
      runs: 4,
      runsElsewhere: 1,
      seconds: 179,
      intervalSeconds: 60,
      steadySeconds: 240,
      alarmPending: true,
    });
    expect(b.counters.doRowsWritten).toBe(6300);
    // An alarm run is a Durable Object request.
    expect(b.counters.doRequests).toBe(3);
  });

  it("does not depend on where the stretch happens to end", () => {
    // The same timer, with the stretch cut just before or just after a run.
    const runs = (n: number) => Array.from({ length: n }, (_, i) => alarm(`a${i}`, at(10 + i * 60), 2000)).flat();
    const perSecond = (b: ReturnType<typeof measureBackground>) => b.counters.doRowsWritten / b.seconds;
    const three = measureBackground(runs(3), { startMs: at(0), endMs: at(180) });
    const four = measureBackground(runs(4), { startMs: at(0), endMs: at(200) });
    expect(perSecond(three)).toBeCloseTo(2000 / 60, 6);
    expect(perSecond(four)).toBeCloseTo(2000 / 60, 6);
  });

  it("estimates from a single run and says that is what it did", () => {
    const b = measureBackground([...alarm("a1", at(200), 4000)], steady);
    expect(b).toMatchObject({ basis: "single-run", runs: 1, seconds: 240, intervalSeconds: null });
    expect(b.counters.doRowsWritten).toBe(4000);
  });

  it("reports an alarm that is set and never ran, and bills nothing for it", () => {
    const b = measureBackground([...request("r1", at(5)), setAlarm("r1", at(5), at(3605))], steady);
    expect(b).toMatchObject({ basis: "none", runs: 0, seconds: 0, alarmPending: true });
    expect(b.counters.doRowsWritten).toBe(0);
    // An alarm that was due inside the stretch is not "pending".
    expect(measureBackground([setAlarm("r1", at(5), at(65))], steady).alarmPending).toBe(false);
  });

  it("ignores runs outside the steady stretch", () => {
    const b = measureBackground([...alarm("a1", at(-5), 9000), ...alarm("a2", at(250), 9000)], steady);
    expect(b).toMatchObject({ basis: "none", runs: 0, runsElsewhere: 2 });
  });
});

describe("timers in the design fingerprint", () => {
  const usage = (background: ReturnType<typeof measureBackground>) => ({
    source: "runtime-spans" as const,
    phases: [],
    background,
    unattributed: background.counters,
    total: background.counters,
    topQueries: [],
    unpriced: {},
    spans: 0,
    warnings: [],
  });

  it("says how often a timer ran and what a run wrote", () => {
    const spans = [...alarm("a1", at(60), 9000), ...alarm("a2", at(120), 2100), ...alarm("a3", at(180), 2100)];
    const design = fingerprintDesign(null, usage(measureBackground(spans, steady)))!;
    expect(design.timer).toEqual({ runs: 3, everySeconds: 60, rowsWrittenPerRun: 2100, pending: false });
    expect(describeDesign(design)).toBe("durable-object (a timer about every 60 s writes 2100 rows)");
  });

  it("says when a timer was set and never seen", () => {
    expect(describeTimer({ runs: 0, everySeconds: null, rowsWrittenPerRun: 0, pending: true })).toBe("a timer is set and never ran");
    expect(describeTimer({ runs: 0, everySeconds: null, rowsWrittenPerRun: 0, pending: false })).toBeNull();
    expect(describeTimer({ runs: 1, everySeconds: null, rowsWrittenPerRun: 40, pending: false })).toBe("a timer ran once and wrote 40 rows");
  });
});

describe("runPaced", () => {
  it("sends each stream on its own schedule, however slowly the app answers", async () => {
    const sentAt: Record<string, number[]> = { fast: [], slow: [] };
    const start = performance.now();
    const result = await runPaced(0.5, [
      {
        id: "fast",
        perSecond: 40,
        // Each answer takes longer than the gap between requests: a closed loop would fall behind.
        send: async () => {
          sentAt.fast.push(performance.now() - start);
          await new Promise((r) => setTimeout(r, 60));
          return true;
        },
      },
      {
        id: "slow",
        perSecond: 10,
        send: async (i) => {
          sentAt.slow.push(performance.now() - start);
          return i !== 2;
        },
      },
    ]);
    expect(result.sent).toEqual({ fast: 20, slow: 5 });
    expect(result.failed).toEqual({ fast: 0, slow: 1 });
    expect(result.seconds).toBeGreaterThanOrEqual(0.5);
    expect(result.seconds).toBeLessThan(0.75);
    // The 20th request went out near 475 ms, not after 19 answers of 60 ms.
    expect(sentAt.fast[19]).toBeLessThan(560);
    expect(sentAt.slow[4]).toBeGreaterThanOrEqual(395);
  });

  it("counts a rejected request as failed and keeps going", async () => {
    const result = await runPaced(0.1, [
      { id: "x", perSecond: 50, send: async (i) => { if (i % 2) throw new Error("no"); return true; } },
    ]);
    expect(result.sent.x).toBe(5);
    expect(result.failed.x).toBe(2);
  });

  it("holds a request back when too many are in flight, and sends it late instead of dropping it", async () => {
    let now = 0;
    let most = 0;
    const started = performance.now();
    const result = await runPaced(
      0.2,
      [
        {
          id: "x",
          perSecond: 200,
          // The app stops answering for the first 150 ms, then answers at once.
          send: async () => {
            now += 1;
            most = Math.max(most, now);
            const stalled = 150 - (performance.now() - started);
            if (stalled > 0) await new Promise((r) => setTimeout(r, stalled));
            now -= 1;
            return true;
          },
        },
      ],
      { maxInFlight: 8 },
    );
    expect(most).toBe(8);
    expect(result.maxInFlight).toBe(8);
    expect(result.scheduled.x).toBe(40);
    expect(result.sent.x).toBe(40);
    expect(result.failed.x).toBe(0);
    // The ninth request was due at 40 ms and went out when the stall ended.
    expect(result.maxLagMs).toBeGreaterThanOrEqual(90);
    expect(result.seconds).toBeLessThan(0.4);
  });

  it("bounds what is in flight by default", async () => {
    let now = 0;
    let most = 0;
    const result = await runPaced(0.1, [
      {
        id: "x",
        perSecond: 2000,
        send: async () => {
          now += 1;
          most = Math.max(most, now);
          await new Promise((r) => setTimeout(r, 80));
          now -= 1;
          return true;
        },
      },
    ]);
    expect(most).toBe(DEFAULT_MAX_IN_FLIGHT);
    expect(result.sent.x).toBe(200);
  });

  it("can end on time, leaving unsent what the app could not keep up with", async () => {
    const result = await runPaced(
      0.2,
      [{ id: "x", perSecond: 100, send: async () => new Promise<boolean>((r) => setTimeout(() => r(true), 50)) }],
      { maxInFlight: 2, stopAtEnd: true },
    );
    // Two at a time, 50 ms each: about eight fit in 200 ms where twenty were scheduled.
    expect(result.scheduled.x).toBe(20);
    expect(result.sent.x).toBeGreaterThanOrEqual(6);
    expect(result.sent.x).toBeLessThanOrEqual(10);
    expect(result.failed.x).toBe(0);
    expect(result.seconds).toBeLessThan(0.32);
  });

  it("sends a whole number of requests, and at least one of any stream with a rate", () => {
    expect(pacedCount(5_000_000 / 2_592_000, 240)).toBe(462);
    expect(pacedCount(0.001, 240)).toBe(1);
    expect(pacedCount(0, 240)).toBe(0);
  });
});
