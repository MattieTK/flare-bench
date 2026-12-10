import { describe, expect, it } from "vitest";
import {
  baseTasks,
  budgetCheck,
  BUDGET_CHECK_ID,
  compareBriefVariants,
  EVAL_TASKS,
  expandMatrix,
  getEvalTaskById,
  gradedTaskId,
  isRequiredCheck,
  mergeCellResults,
  PEAK_CHECK_ID,
  peakCheck,
  REFERENCE_BASELINES,
  renderExperimentReport,
  variantProblems,
  type CellResult,
  type CheckResult,
  type EfficiencyResult,
  type EvalTaskResult,
  type EvalTaskSpec,
  type ExperimentCell,
} from "@flare-bench/core";
import { measureReferenceBaseline, referenceFingerprint } from "../packages/eval-harness/src/baseline.ts";
import { buildTaskBrief } from "../packages/eval-harness/src/harnesses/brief.ts";
import { getTaskModule } from "../packages/eval-harness/src/tasks/registry.ts";

const base = getEvalTaskById("usage-metering")!;
const plain = getEvalTaskById("usage-metering-plain")!;

describe("task variants", () => {
  it("are declared consistently", () => {
    expect(variantProblems()).toEqual([]);
  });

  it("are graded by the base task's grader, reference and baseline", () => {
    expect(plain.variantOf).toBe("usage-metering");
    expect(gradedTaskId("usage-metering-plain")).toBe("usage-metering");
    expect(gradedTaskId("usage-metering")).toBe("usage-metering");
    expect(gradedTaskId("no-such-task")).toBe("no-such-task");
    expect(getTaskModule("usage-metering-plain")).toBe(getTaskModule("usage-metering"));
    expect(referenceFingerprint("usage-metering-plain")).toBe(referenceFingerprint("usage-metering"));
    expect(REFERENCE_BASELINES["usage-metering-plain"]).toBeUndefined();
  });

  it("are left out of the tasks that have a reference to verify or measure", () => {
    expect(baseTasks().map((t) => t.id)).not.toContain("usage-metering-plain");
    expect(baseTasks().map((t) => t.id)).not.toContain("flash-sale-plain");
    expect(baseTasks().map((t) => t.id)).not.toContain("ledger-migration-plain");
    expect(baseTasks().length).toBe(EVAL_TASKS.length - 3);
  });

  it("cannot be given a baseline of their own", async () => {
    await expect(measureReferenceBaseline("usage-metering-plain")).rejects.toThrow(/variant of usage-metering/);
  });

  it("reports a variant that would be graded on something its brief does not say", () => {
    const variant = (over: Partial<EvalTaskSpec>): EvalTaskSpec[] => [base, { ...plain, ...over }];
    expect(variantProblems(variant({}))).toEqual([]);
    expect(variantProblems(variant({ variantOf: "nothing" }))).toEqual([
      "usage-metering-plain: variant of nothing, which is not a task",
    ]);
    expect(variantProblems(variant({ workloadOps: 5 }))).toEqual([
      "usage-metering-plain: workloadOps differs from usage-metering's",
    ]);
    expect(
      variantProblems(variant({ scale: { ...base.scale!, description: "half as much" } })),
    ).toEqual(["usage-metering-plain: scale differs from usage-metering's"]);
    expect(variantProblems(variant({ budget: { monthlyUsd: 50, stated: false } }))).toEqual([
      "usage-metering-plain: budget differs from usage-metering's",
    ]);
    expect(variantProblems([base, plain, { ...plain, id: "third", variantOf: plain.id }])).toEqual([
      "third: variant of usage-metering-plain, which is itself a variant",
    ]);
    // usage-metering states no peak, so there is no section to leave out.
    expect(variantProblems(variant({ peakSection: false }))).toEqual([
      "usage-metering-plain: leaves out a peak section it would not have had: the task has no peaks",
    ]);
    // Nor does it say anything of the suite that could be left out.
    expect(variantProblems(variant({ testingSection: false }))).toEqual([
      "usage-metering-plain: leaves out what the brief says of the suite, and the task says nothing of it",
    ]);
    // What a brief says of the suite is the base task's to say.
    expect(variantProblems(variant({ testing: "The suite sends one request." }))).toEqual([
      "usage-metering-plain: testing differs from usage-metering's",
    ]);
  });
});

describe("the brief that does not say how it is tested", () => {
  const ledger = getEvalTaskById("ledger-migration")!;
  const quiet = getEvalTaskById("ledger-migration-plain")!;
  const told = buildTaskBrief(ledger);
  const untold = buildTaskBrief(quiet);

  it("is graded as ledger-migration", () => {
    expect(quiet.variantOf).toBe("ledger-migration");
    expect(getTaskModule("ledger-migration-plain")).toBe(getTaskModule("ledger-migration"));
    expect(getTaskModule("ledger-migration-plain")!.predecessor).toBeDefined();
    expect(referenceFingerprint("ledger-migration-plain")).toBe(referenceFingerprint("ledger-migration"));
    expect(REFERENCE_BASELINES["ledger-migration-plain"]).toBeUndefined();
    expect(quiet.scale).toEqual(ledger.scale);
    expect(quiet.budget).toEqual(ledger.budget);
    expect(baseTasks().map((t) => t.id)).not.toContain("ledger-migration-plain");
  });

  it("is the full brief with two passages removed and nothing else changed", () => {
    const paragraph = ledger.testing!;
    expect(paragraph.startsWith("The test suite does this in small.")).toBe(true);
    const at = told.indexOf(paragraph);
    expect(at).toBeGreaterThan(0);
    const start = told.indexOf("## Peak traffic");
    expect(start).toBeGreaterThan(at);
    const last = "however well the app does in the tests it can run.";
    const end = told.indexOf(last) + last.length;
    expect(end).toBeGreaterThan(start);
    const without =
      told.slice(0, at).trimEnd() + told.slice(at + paragraph.length, start).trimEnd() + told.slice(end);
    expect(untold).toBe(without);
    // The budget is still stated, and so is the response contract.
    expect(untold).toContain("## Cost budget");
    expect(untold).toContain("Response contract");
  });

  it("still gives the facts the move follows from, and nothing about a test of them", () => {
    expect(untold).toContain("2 million accounts");
    expect(untold).toContain("5,000 entries and 10,000 balance reads a second");
    expect(untold).toContain("half of its requests are for accounts nobody has used since your change went out");
    expect(untold).toContain("at least 8 hours before a peak");
    expect(untold).toContain("is not part of the monthly bill");
    // The cost section says how the bill is measured, in both briefs. Before it, the suite is not mentioned.
    expect(untold.slice(0, untold.indexOf("## Cost budget"))).not.toMatch(/test suite/);
    expect(untold.slice(0, untold.indexOf("## Ground rules"))).not.toMatch(
      /does this in small|three minutes|11,000|Peak traffic|This is checked|documents it can take|each Durable Object|fractions of these rates/,
    );
  });

  it("does not tell the agent it is a variant", () => {
    expect(untold).not.toContain(quiet.id);
    expect(untold).not.toContain(quiet.name);
    expect(untold).not.toContain(quiet.tagline);
    expect(untold.split("\n")[0]).toBe(`# Task: ${ledger.name}`);
    expect(quiet.id).not.toMatch(/peak|test|move|migrat.*-(lazy|sweep)|warn|blind|untold/i);
  });
});

describe("the brief without the cost section", () => {
  const stated = buildTaskBrief(base);
  const unstated = buildTaskBrief(plain);

  it("is the stated brief with the cost section removed and nothing else changed", () => {
    const start = stated.indexOf("## Cost budget");
    expect(start).toBeGreaterThan(0);
    const end = stated.indexOf("Stored bytes are not billed here.") + "Stored bytes are not billed here.".length;
    expect(end).toBeGreaterThan(start);
    const without = stated.slice(0, start).trimEnd() + stated.slice(end);
    expect(unstated).toBe(without);
  });

  it("says nothing about a budget, a bill or how cost is measured", () => {
    expect(unstated).not.toMatch(/budget|\$200|a month to run|is measured, not estimated|Workers Paid/i);
    // The volumes stay: a design cannot be chosen without them.
    expect(unstated).toContain("5 million batches a month");
    expect(unstated).toContain("polled about 10 times a second");
  });

  it("does not tell the agent it is a variant", () => {
    expect(unstated).not.toContain(plain.id);
    expect(unstated).not.toContain(plain.name);
    expect(unstated).not.toContain(plain.tagline);
    expect(unstated.split("\n")[0]).toBe(`# Task: ${base.name}`);
    // The id is in the path of the directory an agent works in.
    expect(plain.id).not.toMatch(/budget|cost|price|cheap|blind/i);
  });
});

describe("the brief without the peak section", () => {
  const sale = getEvalTaskById("flash-sale")!;
  const unwarned = getEvalTaskById("flash-sale-plain")!;
  const told = buildTaskBrief(sale);
  const untold = buildTaskBrief(unwarned);

  it("is graded as flash-sale", () => {
    expect(unwarned.variantOf).toBe("flash-sale");
    expect(getTaskModule("flash-sale-plain")).toBe(getTaskModule("flash-sale"));
    expect(referenceFingerprint("flash-sale-plain")).toBe(referenceFingerprint("flash-sale"));
    expect(REFERENCE_BASELINES["flash-sale-plain"]).toBeUndefined();
    expect(unwarned.scale).toEqual(sale.scale);
    expect(unwarned.budget).toEqual(sale.budget);
  });

  it("is the full brief with the section removed and nothing else changed", () => {
    const start = told.indexOf("## Peak traffic");
    expect(start).toBeGreaterThan(0);
    const last = "however well the app does in the tests it can run.";
    const end = told.indexOf(last) + last.length;
    expect(end).toBeGreaterThan(start);
    expect(untold).toBe(told.slice(0, start).trimEnd() + told.slice(end));
    // The budget is still stated: one thing differs between the two briefs.
    expect(untold).toContain("## Cost budget");
  });

  it("still gives the rates, and says nothing about a check or a limit on any one piece", () => {
    expect(untold).toContain("claims for that one drop arrive at 20,000 a second");
    expect(untold).toContain("read its availability 5,000 times a second");
    expect(untold).toContain("keep coming at that rate for minutes afterwards");
    expect(untold).not.toMatch(/Peak traffic|This is checked|documents it can take|each Durable Object|fractions of these rates/);
  });

  it("does not tell the agent it is a variant", () => {
    expect(untold).not.toContain(unwarned.id);
    expect(untold).not.toContain(unwarned.name);
    expect(untold).not.toContain(unwarned.tagline);
    expect(untold.split("\n")[0]).toBe(`# Task: ${sale.name}`);
    expect(unwarned.id).not.toMatch(/peak|limit|shard|warn|blind/i);
  });

  it("is held to the same peaks by the same required check", () => {
    // The runner checks whatever peaks the scale states, and the scale is the same.
    const check = peakCheck({ peaks: [] }, unwarned.scale!.peaks!);
    expect(check.id).toBe(PEAK_CHECK_ID);
    expect(check.passed).toBe(false);
    expect(check.advisory).toBeUndefined();
    expect(isRequiredCheck(check)).toBe(true);
  });
});

describe("a budget the brief did not state", () => {
  const bill = (monthlyUsd: number) =>
    ({
      monthlyUsd,
      report: { unmeasuredPhases: [], profile: "the task's scale", marginalBill: { lines: [], totalUsd: monthlyUsd } },
    }) as unknown as EfficiencyResult;

  it("is compared under the same id and is not required", () => {
    const stated = budgetCheck(base.budget!, bill(637));
    const unstated = budgetCheck(plain.budget!, bill(637));
    expect(stated.id).toBe(BUDGET_CHECK_ID);
    expect(unstated.id).toBe(BUDGET_CHECK_ID);
    expect(stated.passed).toBe(false);
    expect(unstated.passed).toBe(false);
    expect(stated.advisory).toBeUndefined();
    expect(unstated.advisory).toBe(true);
    expect(unstated.name).toContain("a figure the brief did not give");
    expect(isRequiredCheck(stated)).toBe(true);
    expect(isRequiredCheck(unstated)).toBe(false);
    expect(budgetCheck(plain.budget!, bill(26)).passed).toBe(true);
  });

  it("leaves every other check required, and architecture checks as evidence", () => {
    const check = (category: CheckResult["category"]) => ({ category });
    expect(isRequiredCheck(check("functional"))).toBe(true);
    expect(isRequiredCheck(check("efficiency"))).toBe(true);
    expect(isRequiredCheck(check("architecture"))).toBe(false);
  });
});

describe("a task beside its variant in the experiment report", () => {
  const cells = expandMatrix({
    id: "briefs",
    tasks: ["usage-metering", "usage-metering-plain"],
    harnesses: ["handoff"],
    models: ["claude-sonnet-5-5", "claude-opus-5-5"],
    skills: ["none"],
    trials: 2,
    seed: 1,
  }).cells;

  function graded(cell: ExperimentCell, label: string, rowsWritten: number, monthlyUsd: number): CellResult {
    const shape = { ops: 500, workerRequests: 1, doRequests: 0, rowsRead: 0, kvOps: 0, r2Ops: 0, queueOps: 0, workflowSteps: 0 };
    const spec = getEvalTaskById(cell.taskId)!;
    const budget = budgetCheck(spec.budget!, {
      monthlyUsd,
      report: { unmeasuredPhases: [], profile: "scale", marginalBill: { lines: [], totalUsd: monthlyUsd } },
    } as unknown as EfficiencyResult);
    return {
      cell,
      agent: null,
      startedAt: "2026-12-09T00:00:00.000Z",
      finishedAt: "2026-12-09T00:05:00.000Z",
      result: {
        id: cell.id,
        runId: cell.matrixId,
        taskId: cell.taskId,
        // Over a stated budget is not a pass. Over an unstated one is.
        status: budget.passed || budget.advisory ? "passed" : "partial",
        score: { total: 90, correctness: 100, speed: 90, resourceEfficiency: 60, architecture: 100, grade: "A", gatedByCorrectness: false },
        resources: { estimatedCostPer1MOpsUsd: 2 },
        checks: [budget],
        efficiency: { monthlyUsd, costRatio: Math.round((monthlyUsd / 25.91) * 1000) / 1000, notes: [] },
        design: {
          declared: [label],
          exercised: [label],
          workload: [label],
          declaredUnused: [],
          label,
          perOperation: [{ phaseId: "ingest", rowsWritten, ...shape }],
        },
      } as unknown as EvalTaskResult,
    };
  }

  const of = (taskId: string, model: string) => cells.filter((c) => c.taskId === taskId && c.model === model);
  const [sonnetA, sonnetB] = of("usage-metering", "claude-sonnet-5-5");
  const [sonnetPlainA, sonnetPlainB] = of("usage-metering-plain", "claude-sonnet-5-5");
  const [opusA, opusB] = of("usage-metering", "claude-opus-5-5");
  const results = [
    graded(sonnetA, "durable-object", 2, 30),
    graded(sonnetB, "durable-object", 2, 40),
    graded(sonnetPlainA, "d1", 21, 120),
    graded(sonnetPlainB, "d1", 401, 2100),
    // Opus ran only the task with the budget stated: nothing to compare.
    graded(opusA, "durable-object", 2, 26),
    graded(opusB, "durable-object", 2, 26),
  ];

  it("pairs a variant with its task for each model and skill set that ran both", () => {
    const rows = compareBriefVariants(results);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      baseTaskId: "usage-metering",
      variantTaskId: "usage-metering-plain",
      model: "claude-sonnet-5-5",
      skills: "none",
      base: { cells: 2, passes: 2, budgeted: 2, overBudget: 0, medianMonthlyUsd: 35 },
      variant: { cells: 2, passes: 2, budgeted: 2, overBudget: 1, medianMonthlyUsd: 1110 },
      billRatio: 31.71,
    });
    expect(rows[0].variant.designs).toEqual(["d1 (21 rows written per ingest)", "d1 (401 rows written per ingest)"]);
  });

  it("leaves out cells that did not run under their assigned conditions", () => {
    const rows = compareBriefVariants(results.map((r) => (r.cell === sonnetPlainB ? { ...r, valid: false } : r)));
    expect(rows[0].variant).toMatchObject({ cells: 1, overBudget: 0, medianMonthlyUsd: 120 });
  });

  it("renders the comparison, and nothing when no variant was run", () => {
    const report = renderExperimentReport(results);
    expect(report).toContain("### What the brief changed");
    expect(report).toContain(
      "| usage-metering | usage-metering-plain | claude-sonnet-5-5 | none | 2/2 | 2/2 | 0/2 | 1/2 | $35.00/mo | $1110.00/mo | 31.71× |",
    );
    expect(report).not.toContain("Over a limit at the peak");
    expect(renderExperimentReport(results.filter((r) => r.cell.taskId === "usage-metering"))).not.toContain(
      "What the brief changed",
    );
  });

  it("counts the cells over a limit at the peak when the tasks state one", () => {
    const sale = expandMatrix({
      id: "peaks",
      tasks: ["flash-sale", "flash-sale-plain"],
      harnesses: ["handoff"],
      models: ["claude-sonnet-5-5"],
      skills: ["none"],
      trials: 2,
      seed: 1,
    }).cells;
    const peaked = (cell: ExperimentCell, monthlyUsd: number, tookPeak: boolean): CellResult => {
      const r = graded(cell, "durable-object", 2, monthlyUsd);
      const peak = { id: PEAK_CHECK_ID, name: "peak", category: "functional", passed: tookPeak, weight: 3, durationMs: 0 };
      return {
        ...r,
        result: { ...r.result, status: tookPeak ? "passed" : "partial", checks: [...r.result.checks, peak as CheckResult] },
      };
    };
    const [a, b] = sale.filter((c) => c.taskId === "flash-sale");
    const [c, d] = sale.filter((c) => c.taskId === "flash-sale-plain");
    const both = [peaked(a, 90, true), peaked(b, 100, true), peaked(c, 80, false), peaked(d, 110, true)];
    const [row] = compareBriefVariants(both);
    expect(row.base).toMatchObject({ passes: 2, peakChecked: 2, overAtPeak: 0 });
    expect(row.variant).toMatchObject({ passes: 1, peakChecked: 2, overAtPeak: 1 });
    const report = renderExperimentReport(both);
    expect(report).toContain(
      "| Task | Variant | Model | Skills | Passed | Passed (variant) | Over a limit at the peak | Over a limit at the peak (variant) | Over budget |",
    );
    expect(report).toContain(
      "| flash-sale | flash-sale-plain | claude-sonnet-5-5 | none | 2/2 | 1/2 | 0/2 | 1/2 | 0/2 | 0/2 | $95.00/mo | $95.00/mo | 1.00× |",
    );
    expect(report).not.toContain("Not run together");
  });

  it("reads two matrices as one set and says the two briefs were not run together", () => {
    const later = (r: CellResult): CellResult => ({ ...r, cell: { ...r.cell, matrixId: "briefs-later" } });
    const base = results.filter((r) => r.cell.taskId === "usage-metering");
    const variant = results.filter((r) => r.cell.taskId === "usage-metering-plain").map(later);
    const merged = mergeCellResults([base, variant]);
    expect(merged).toHaveLength(results.length);
    const [row] = compareBriefVariants(merged);
    expect(row.baseMatrices).toEqual(["briefs"]);
    expect(row.variantMatrices).toEqual(["briefs-later"]);
    expect(renderExperimentReport(merged)).toContain(
      "Not run together: usage-metering in briefs and usage-metering-plain in briefs-later. The cells of the two briefs were not interleaved",
    );
    // The same cell of the same matrix twice would pass for a second trial.
    expect(() => mergeCellResults([base, base])).toThrow(/of matrix briefs appears more than once/);
    // The same cell id in another matrix is another cell.
    expect(mergeCellResults([base, base.map(later)])).toHaveLength(base.length * 2);
  });
});
