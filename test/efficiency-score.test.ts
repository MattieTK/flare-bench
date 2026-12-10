import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildBaseline,
  computeFrontierScore,
  emptyCounters,
  evaluateEfficiency,
  baseTasks,
  EVAL_TASKS,
  getEvalTaskById,
  projectEfficiency,
  BACKGROUND_PHASE_ID,
  STANDING_PHASE_ID,
  RATE_CARD_RETRIEVED_AT,
  REFERENCE_BASELINES,
  renderEfficiencyResult,
  type PhaseMeasurement,
  type ReferenceBaseline,
  type ResourceMetrics,
  type ScaleProfile,
  type UsageCounters,
} from "@flare-bench/core";
import {
  getTaskModule,
  referenceFingerprint,
  renderBaselinesModule,
} from "@flare-bench/eval-harness";

const profile: ScaleProfile = {
  description: "100M consumes a month",
  phases: [{ id: "consume", label: "Consume", opsPerMonth: 100_000_000, hot: true }],
};

function phase(ops: number, per: Partial<UsageCounters>, phaseId = "consume"): PhaseMeasurement {
  const counters = emptyCounters();
  for (const [k, v] of Object.entries(per) as Array<[keyof UsageCounters, number]>) {
    counters[k] = v * ops;
  }
  return { phaseId, ops, counters };
}

// Per-consume usage of the ledger reference as measured after it was tightened,
// and of the version it replaced (the numbers the meter reported for each).
const lean = phase(200, {
  workerRequests: 1.005,
  doRequests: 1.005,
  doRowsRead: 5.1,
  doRowsWritten: 3.055,
  d1RowsWritten: 1,
  queueOperations: 0.12,
});
const wasteful = phase(200, {
  workerRequests: 1.04,
  doRequests: 1.05,
  doRowsRead: 110.96,
  doRowsWritten: 22.39,
  d1RowsWritten: 3,
  queueOperations: 0.57,
});

function baselineFrom(m: PhaseMeasurement, overrides: Partial<ReferenceBaseline> = {}) {
  return {
    ...buildBaseline("t", [projectEfficiency(profile, [m])], "fp", "2026-12-09T00:00:00.000Z"),
    ...overrides,
  };
}

describe("evaluateEfficiency", () => {
  it("scores a candidate that matches the reference at 100", () => {
    const result = evaluateEfficiency(profile, [lean], baselineFrom(lean));
    expect(result.costRatio).toBe(1);
    expect(result.costScore).toBe(100);
    expect(result.notes).toEqual([]);
  });

  it("prices rows written, not rows read, as what makes the old ledger design expensive", () => {
    const result = evaluateEfficiency(profile, [wasteful], baselineFrom(lean));
    // ~$26 vs ~$4.57 per million consumes.
    expect(result.costRatio).toBeGreaterThan(5);
    expect(result.costRatio).toBeLessThan(6.5);
    expect(result.costScore).toBeGreaterThan(25);
    expect(result.costScore).toBeLessThan(35);
    const top = result.report.marginalBill.lines[0];
    expect(top.dimension).toBe("do.rowsWritten");
    const rowsRead = result.report.marginalBill.lines.find((l) => l.dimension === "do.rowsRead");
    expect(rowsRead!.usd).toBeLessThan(top.usd / 100);
  });

  it("gives no bonus for beating the reference", () => {
    const result = evaluateEfficiency(profile, [lean], baselineFrom(wasteful));
    expect(result.costRatio).toBeLessThan(0.25);
    expect(result.costScore).toBe(100);
  });

  it("does not score a bill that is missing a phase", () => {
    const two: ScaleProfile = {
      description: "two phases",
      phases: [
        ...profile.phases,
        { id: "export", label: "Export", opsPerMonth: 1_000_000 },
      ],
    };
    const result = evaluateEfficiency(two, [lean], baselineFrom(lean));
    expect(result.costScore).toBeUndefined();
    expect(result.costRatio).toBeUndefined();
    expect(result.notes[0]).toContain("export");
    expect(result.monthlyUsd).toBeGreaterThan(0);
  });

  it("does not score without a baseline, and says why", () => {
    const result = evaluateEfficiency(profile, [lean]);
    expect(result.costScore).toBeUndefined();
    expect(result.notes[0]).toContain("eval rebaseline");
  });

  it("flags a baseline priced with another rate card but still scores", () => {
    const result = evaluateEfficiency(
      profile,
      [lean],
      baselineFrom(lean, { rateCardRetrievedAt: "2025-01-01" }),
    );
    expect(result.costScore).toBe(100);
    expect(result.notes.join(" ")).toContain("2025-01-01");
  });

  it("renders the bill, the comparison and the findings", () => {
    const chatty = phase(200, { workerRequests: 1, doRequests: 4, doRowsWritten: 3 });
    const text = renderEfficiencyResult(
      "edge-rate-ledger",
      evaluateEfficiency(profile, [chatty], baselineFrom(lean)),
    );
    expect(text).toContain("edge-rate-ledger: $");
    expect(text).toContain("x the reference");
    expect(text).toContain("phase consume");
    expect(text).toContain("Several Durable Object calls per request");
    expect(renderEfficiencyResult("x")).toContain("no projected bill");
  });
});

describe("buildBaseline", () => {
  it("takes the median of the runs and reports their spread", () => {
    const runs = [1, 1.02, 1.5].map((f) =>
      projectEfficiency(profile, [phase(200, { doRowsWritten: 3 * f })]),
    );
    const b = buildBaseline("t", runs, "fp", "now");
    expect(b.monthlyUsd).toBeCloseTo(306, 0);
    expect(b.runs).toBe(3);
    expect(b.spread).toBeCloseTo(0.49, 2);
    expect(b.phases).toEqual([{ phaseId: "consume", usdPerMillionOps: 3.06 }]);
    expect(b.rateCardRetrievedAt).toBe(RATE_CARD_RETRIEVED_AT);
  });

  it("refuses an empty set", () => {
    expect(() => buildBaseline("t", [], "fp", "now")).toThrow();
  });
});

describe("frontier score with a measured cost comparison", () => {
  const task = getEvalTaskById("edge-rate-ledger")!;
  const checks = [
    { id: "f", name: "f", category: "functional" as const, passed: true, weight: 2, durationMs: 1 },
    { id: "a", name: "a", category: "architecture" as const, passed: true, weight: 1, durationMs: 1 },
  ];
  const latency = { count: 200, errors: 0, p50Ms: 5, p90Ms: 10, p95Ms: 12, p99Ms: 20, maxMs: 30, meanMs: 6, rps: 400 };
  const resources: ResourceMetrics = {
    bundleRawBytes: 50_000,
    bundleGzipBytes: 18_000,
    assetBytes: 0,
    startupCpuMs: 25,
    startupWallMs: 30,
    cpuMsPerReq: 0.5,
    d1Queries: 5,
    d1RowsRead: 0,
    d1RowsWritten: 200,
    d1DbBytes: 16_384,
    doRequests: 205,
    doSqliteRowsRead: 200,
    doSqliteRowsWritten: 200,
    doSqliteDbBytes: 32_768,
    kvReads: 0,
    kvWrites: 0,
    r2ClassAOps: 0,
    r2ClassBOps: 0,
    r2StoredBytes: 0,
    queueMessages: 5,
    workflowSteps: 0,
    originHits: 0,
    workloadOps: 200,
    // Far over the absolute SLA: only matters when there is no comparison.
    estimatedCostPer1MOpsUsd: 26,
  };

  it("uses the reference comparison instead of the absolute cost target", () => {
    const absolute = computeFrontierScore(task, checks, latency, resources);
    const matched = computeFrontierScore(task, checks, latency, resources, { costScore: 100 });
    const wastefulScore = computeFrontierScore(task, checks, latency, resources, { costScore: 30 });
    expect(matched.resourceEfficiency).toBe(100);
    expect(wastefulScore.resourceEfficiency).toBe(72);
    expect(absolute.resourceEfficiency).toBeLessThan(wastefulScore.resourceEfficiency);
    expect(matched.total - wastefulScore.total).toBeCloseTo(5.6, 1);
  });

  it("leaves an advisory check out of the score, passed or failed", () => {
    const measured = { id: "first-reads-prompt", name: "by the clock", category: "fault" as const, weight: 4, durationMs: 0, advisory: true };
    const without = computeFrontierScore(task, checks, latency, resources, { costScore: 100 });
    expect(computeFrontierScore(task, [...checks, { ...measured, passed: false }], latency, resources, { costScore: 100 })).toEqual(without);
    expect(computeFrontierScore(task, [...checks, { ...measured, passed: true }], latency, resources, { costScore: 100 })).toEqual(without);
    // The same check, required, is not left out.
    const required = computeFrontierScore(task, [...checks, { ...measured, advisory: false, passed: false }], latency, resources, { costScore: 100 });
    expect(required.total).toBeLessThan(without.total);
  });

  it("falls back to the absolute target when the comparison is unscored", () => {
    const absolute = computeFrontierScore(task, checks, latency, resources);
    const unscored = computeFrontierScore(task, checks, latency, resources, {});
    expect(unscored).toEqual(absolute);
  });
});

describe("reference baselines", () => {
  // A variant has no reference or baseline of its own.
  const scaled = baseTasks().filter((t) => t.scale);

  it("every task declares a scale profile", () => {
    expect(EVAL_TASKS.filter((t) => t.scale).map((t) => t.id)).toEqual(EVAL_TASKS.map((t) => t.id));
  });

  it.each(scaled.map((t) => t.id))("%s: the grader meters every phase of its profile", (taskId) => {
    const spec = getEvalTaskById(taskId)!;
    const grader = readFileSync(join(getTaskModule(taskId)!.referenceDir, "..", "grader.ts"), "utf8");
    for (const p of spec.scale!.phases) {
      expect(grader, `phase ${p.id}`).toContain(`meter.begin("${p.id}")`);
    }
    expect(spec.scale!.phases.some((p) => p.hot)).toBe(true);
  });

  // A baseline is only meaningful for the exact reference, grader workload,
  // scale profile and rate card it was measured with. If this fails, run
  // `pnpm flare-bench eval rebaseline` and commit the result.
  it.each(scaled.map((t) => t.id))("%s: the stored baseline matches the current reference", (taskId) => {
    const baseline = REFERENCE_BASELINES[taskId];
    expect(baseline, "missing baseline").toBeDefined();
    expect(baseline.fingerprint).toBe(referenceFingerprint(taskId));
    expect(baseline.rateCardRetrievedAt).toBe(RATE_CARD_RETRIEVED_AT);
    expect(baseline.monthlyUsd).toBeGreaterThan(0);
    expect(baseline.spread).toBeLessThan(0.05);
    // A reference that does work on a timer has that work as a phase of its own, after the task's.
    // A task that holds things at rest has a phase for what they cost, and the reference's is nothing.
    const extra = [BACKGROUND_PHASE_ID, STANDING_PHASE_ID];
    expect(baseline.phases.map((p) => p.phaseId).filter((id) => !extra.includes(id))).toEqual(
      getEvalTaskById(taskId)!.scale!.phases.map((p) => p.id),
    );
    const standing = baseline.phases.find((p) => p.phaseId === STANDING_PHASE_ID);
    expect(standing !== undefined).toBe(getEvalTaskById(taskId)!.scale!.standing !== undefined);
    if (standing) expect(standing.usdPerMillionOps).toBe(0);
  });

  it("renders a baselines module that round-trips", () => {
    const src = renderBaselinesModule(REFERENCE_BASELINES);
    const json = src.slice(src.indexOf("= {") + 2, src.lastIndexOf(";"));
    expect(JSON.parse(json)).toEqual(REFERENCE_BASELINES);
    expect(src.startsWith("// Generated")).toBe(true);
  });
});
