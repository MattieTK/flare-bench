import { describe, expect, it } from "vitest";
import {
  expandMatrix,
  renderExperimentReport,
  summarizeFailures,
  type CellResult,
  type CheckResult,
  type EvalTaskResult,
  type ExperimentCell,
} from "@flare-bench/core";

const cells = expandMatrix({
  id: "failures",
  tasks: ["usage-metering", "flash-sale"],
  harnesses: ["handoff"],
  models: ["claude-sonnet-5-5", "claude-opus-5-5"],
  skills: ["none", "cloudflare"],
  trials: 2,
  seed: 1,
}).cells;

const check = (id: string, passed: boolean, set: Partial<CheckResult> = {}): CheckResult => ({
  id,
  name: `What ${id} requires`,
  category: "functional",
  passed,
  weight: 1,
  durationMs: 0,
  ...(passed ? {} : { detail: `${id} went wrong` }),
  ...set,
});

function graded(cell: ExperimentCell, checks: CheckResult[], valid = true): CellResult {
  const failedRequired = checks.some((c) => !c.passed && c.category !== "architecture" && !c.advisory);
  return {
    cell,
    agent: null,
    startedAt: "2026-12-09T00:00:00.000Z",
    finishedAt: "2026-12-09T00:05:00.000Z",
    ...(valid ? {} : { valid: false, invalidReasons: ["skills leaked"] }),
    result: {
      id: cell.id,
      runId: cell.matrixId,
      taskId: cell.taskId,
      status: failedRequired ? "partial" : "passed",
      score: { total: 90, correctness: 100, speed: 90, resourceEfficiency: 60, architecture: 100, grade: "A", gatedByCorrectness: false },
      resources: { estimatedCostPer1MOpsUsd: 2 },
      checks,
    } as unknown as EvalTaskResult,
  };
}

const of = (taskId: string, model: string, skills: string) =>
  cells.filter((c) => c.taskId === taskId && c.model === model && c.skills === skills);

describe("what failed", () => {
  const [sonnetA, sonnetB] = of("flash-sale", "claude-sonnet-5-5", "none");
  const [opusA, opusB] = of("flash-sale", "claude-opus-5-5", "none");
  const [skilledA, skilledB] = of("flash-sale", "claude-opus-5-5", "cloudflare");
  const [metering] = of("usage-metering", "claude-sonnet-5-5", "none");
  const all = (failing: string[], extra: CheckResult[] = []) => [
    ...["func-claims-exact", "conc-exact-sellout", "peak-throughput", "crash-holds-kept"].map((id) => check(id, !failing.includes(id))),
    ...extra,
  ];
  const results = [
    graded(sonnetA, all(["peak-throughput"])),
    graded(sonnetB, all(["peak-throughput", "crash-holds-kept"])),
    graded(opusA, all(["peak-throughput"])),
    graded(opusB, all([])),
    graded(skilledA, all(["conc-exact-sellout"], [check("arch-do-sqlite", false, { category: "architecture" })])),
    // Not required: an architecture check, and a budget the brief never stated.
    graded(skilledB, all([], [check("arch-do-sqlite", false, { category: "architecture" }), check("budget-monthly-bill", false, { category: "efficiency", advisory: true })])),
    graded(metering, [check("func-period-by-utc-month", false, { detail: "status=200 accepted=24\n  march: all exact | april: all exact" }), check("restart-usage-survives", true)]),
  ];

  it("counts each required check by the cells that failed it, most failed first, task by task", () => {
    const failures = summarizeFailures(results);
    expect(failures.map((f) => [f.taskId, f.checkId, f.failed, f.graded])).toEqual([
      ["flash-sale", "peak-throughput", 3, 6],
      ["flash-sale", "conc-exact-sellout", 1, 6],
      ["flash-sale", "crash-holds-kept", 1, 6],
      ["usage-metering", "func-period-by-utc-month", 1, 1],
    ]);
  });

  it("says who failed it, and for how many it was the only thing between them and a pass", () => {
    const [peak, , crash] = summarizeFailures(results);
    expect(peak.failedBy).toEqual(["claude-opus-5-5 / none", "claude-sonnet-5-5 / none ×2"]);
    // One of the three also failed the crash check.
    expect(peak.onlyFailure).toBe(2);
    expect(crash.onlyFailure).toBe(0);
    expect(peak.name).toBe("What peak-throughput requires");
    expect(peak.example).toBe("peak-throughput went wrong");
  });

  it("leaves out checks that do not decide a pass, and cells that are not counted", () => {
    const ids = summarizeFailures(results).map((f) => f.checkId);
    expect(ids).not.toContain("arch-do-sqlite");
    expect(ids).not.toContain("budget-monthly-bill");
    const excluded = graded(opusB, all(["func-claims-exact"]), false);
    expect(summarizeFailures([...results, excluded]).map((f) => f.checkId)).not.toContain("func-claims-exact");
    expect(summarizeFailures([graded(opusB, all([]))])).toEqual([]);
  });

  it("cuts a long finding to a line", () => {
    const long = graded(opusA, [check("func-claims-exact", false, { detail: "x".repeat(500) })]);
    const [f] = summarizeFailures([long]);
    expect(f.example).toHaveLength(220);
    expect(f.example.endsWith("...")).toBe(true);
  });

  it("is a section of the report when something failed, and absent when nothing did", () => {
    const md = renderExperimentReport(results);
    expect(md).toContain("### What failed");
    expect(md).toContain(
      "| flash-sale | `peak-throughput`: What peak-throughput requires | 3/6 | 2 | claude-opus-5-5 / none; claude-sonnet-5-5 / none ×2 | peak-throughput went wrong |",
    );
    // A detail with a line break and a bar in it stays in its cell.
    expect(md).toContain("| 1/1 | 1 | claude-sonnet-5-5 / none | status=200 accepted=24 march: all exact \\| april: all exact |");
    expect(renderExperimentReport([graded(opusB, all([]))])).not.toContain("What failed");
  });
});
