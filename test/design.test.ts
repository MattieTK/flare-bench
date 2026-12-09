import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUDGET_CHECK_ID,
  declaredProducts,
  describeDesign,
  emptyCounters,
  exercisedProducts,
  fingerprintDesign,
  parseBuildOutput,
  phaseShape,
  expandMatrix,
  renderExperimentReport,
  summarizeDesigns,
  WORKER_ONLY,
  type CellResult,
  type DesignFingerprint,
  type EvalTaskResult,
  type ExperimentCell,
  type MeasuredUsage,
  type UsageCounters,
} from "@flare-bench/core";

const counters = (set: Partial<UsageCounters>): UsageCounters => ({ ...emptyCounters(), ...set });

function usage(
  phases: Array<[id: string, ops: number, set: Partial<UsageCounters>]>,
  outside: Partial<UsageCounters> = {},
  unpriced: Record<string, number> = {},
): MeasuredUsage {
  const measured = phases.map(([phaseId, ops, set]) => ({ phaseId, ops, counters: counters(set) }));
  const total = emptyCounters();
  for (const c of [...measured.map((p) => p.counters), counters(outside)]) {
    for (const k of Object.keys(total) as Array<keyof UsageCounters>) total[k] += c[k];
  }
  return {
    source: "runtime-spans",
    phases: measured,
    unattributed: counters(outside),
    total,
    topQueries: [],
    unpriced,
    spans: 1,
    warnings: [],
  };
}

const fixture = (name: string) =>
  parseBuildOutput(
    JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/preview-safe-orders", `${name}.json`), "utf8")),
  );

describe("declaredProducts", () => {
  it("reads products from bindings, exports and triggers of a real build output, and leaves plain values out", () => {
    expect(declaredProducts(fixture("reference-production"))).toEqual([
      "cron",
      "d1",
      "durable-object",
      "kv",
      "queue",
      "r2",
      "service-binding",
    ]);
  });

  it("sees a different build of the same project as a different declaration", () => {
    // The Preview has no queue and no schedule.
    const preview = declaredProducts(fixture("reference-preview"));
    expect(preview).not.toContain("queue");
    expect(preview).not.toContain("cron");
    expect(preview).toContain("durable-object");
  });

  it("keeps a type it does not know rather than dropping it", () => {
    const config = parseBuildOutput({
      rootConfig: {},
      workers: [{ dir: "default", config: { name: "w", env: { X: { type: "hyperdrive" }, V: { type: "json" } } } }],
    });
    expect(declaredProducts(config)).toEqual(["hyperdrive"]);
    expect(declaredProducts(null)).toEqual([]);
  });
});

describe("exercisedProducts", () => {
  it("names each product the counters show was used", () => {
    expect(exercisedProducts(counters({ workerRequests: 10 }))).toEqual([]);
    expect(exercisedProducts(counters({ doRequests: 1 }))).toEqual(["durable-object"]);
    expect(exercisedProducts(counters({ d1RowsWritten: 3, kvReads: 1, r2ClassB: 1, queueOperations: 3, workflowSteps: 2 }))).toEqual([
      "d1",
      "kv",
      "queue",
      "r2",
      "workflow",
    ]);
  });

  it("counts the Cache API, which has no price and so no counter, and not an outbound fetch", () => {
    expect(exercisedProducts(emptyCounters(), { cache_match: 4 })).toEqual(["cache"]);
    expect(exercisedProducts(emptyCounters(), { outbound_fetch: 9 })).toEqual([]);
  });
});

describe("fingerprintDesign", () => {
  it("labels a design by what its workload touched, not by what it declares", () => {
    const design = fingerprintDesign(
      fixture("reference-production"),
      // The workload used the Durable Object and D1. KV was read once during setup.
      usage([["order", 100, { workerRequests: 100, doRequests: 100, doRowsWritten: 100, d1RowsWritten: 300 }]], { kvReads: 1 }),
    )!;
    expect(design.label).toBe("d1 + durable-object");
    expect(design.workload).toEqual(["d1", "durable-object"]);
    expect(design.exercised).toEqual(["d1", "durable-object", "kv"]);
    // Declared, and nothing in the run touched them. A cron and a service binding cannot be "touched".
    expect(design.declaredUnused).toEqual(["queue", "r2"]);
    expect(design.perOperation).toEqual([
      {
        phaseId: "order",
        ops: 100,
        workerRequests: 1,
        doRequests: 1,
        rowsWritten: 4,
        rowsRead: 0,
        kvOps: 0,
        r2Ops: 0,
        queueOps: 0,
        workflowSteps: 0,
      },
    ]);
  });

  it("calls a workload that touched nothing but the Worker what it is", () => {
    expect(fingerprintDesign(null, usage([["read", 10, { workerRequests: 10 }]]))!.label).toBe(WORKER_ONLY);
  });

  it("gives no fingerprint for a run that was not metered", () => {
    expect(fingerprintDesign(fixture("reference-production"), undefined)).toBeNull();
  });

  it("rounds per-operation units to two places and survives a phase with no operations", () => {
    expect(phaseShape("p", 3, counters({ d1RowsWritten: 64 })).rowsWritten).toBe(21.33);
    expect(phaseShape("p", 0, counters({ d1RowsWritten: 5 })).rowsWritten).toBe(5);
  });
});

describe("describeDesign", () => {
  const design = (rowsWritten: number, rowsRead = 0): DesignFingerprint => ({
    declared: ["d1"],
    exercised: ["d1"],
    workload: ["d1"],
    declaredUnused: [],
    label: "d1",
    perOperation: [
      { phaseId: "read", ops: 10, workerRequests: 1, doRequests: 0, rowsWritten: 0, rowsRead, kvOps: 0, r2Ops: 0, queueOps: 0, workflowSteps: 0 },
      { phaseId: "ingest", ops: 10, workerRequests: 1, doRequests: 0, rowsWritten, rowsRead: 3, kvOps: 0, r2Ops: 0, queueOps: 0, workflowSteps: 0 },
    ],
  });

  it("describes the phase asked for, with the units that decide its bill", () => {
    expect(describeDesign(design(21), "ingest")).toBe("d1 (21 rows written per ingest)");
  });

  it("mentions rows read only when there are enough to matter", () => {
    expect(describeDesign(design(21, 4), "read")).toBe("d1");
    expect(describeDesign(design(21, 20000), "read")).toBe("d1 (20000 rows read per read)");
  });

  it("falls back to the first phase when the hot phase is not named", () => {
    expect(describeDesign(design(21, 20000))).toContain("per read");
  });
});

describe("designs in the experiment report", () => {
  const cells = expandMatrix({
    id: "designs",
    tasks: ["usage-metering"],
    harnesses: ["handoff"],
    models: ["claude-sonnet-5-5", "claude-opus-5-5"],
    skills: ["none", "cloudflare"],
    trials: 1,
    seed: 1,
  }).cells;

  function graded(
    cell: ExperimentCell,
    label: string,
    rowsWritten: number,
    monthlyUsd: number,
    status: EvalTaskResult["status"],
  ): CellResult {
    const shape = { ops: 500, workerRequests: 1, doRequests: 0, rowsRead: 0, kvOps: 0, r2Ops: 0, queueOps: 0, workflowSteps: 0 };
    return {
      cell,
      agent: null,
      startedAt: "2026-12-09T00:00:00.000Z",
      finishedAt: "2026-12-09T00:05:00.000Z",
      result: {
        id: cell.id,
        runId: cell.matrixId,
        taskId: cell.taskId,
        status,
        score: { total: 90, correctness: 100, speed: 90, resourceEfficiency: 60, architecture: 100, grade: "A", gatedByCorrectness: false },
        resources: { estimatedCostPer1MOpsUsd: 2 },
        checks: [
          { id: BUDGET_CHECK_ID, name: "budget", category: "efficiency", passed: monthlyUsd <= 200, weight: 1, durationMs: 0 },
        ],
        efficiency: { monthlyUsd, costRatio: Math.round((monthlyUsd / 25.89) * 1000) / 1000, notes: [] },
        design: {
          declared: label.split(" + "),
          exercised: label.split(" + "),
          workload: label.split(" + "),
          declaredUnused: [],
          label,
          perOperation: [
            { phaseId: "ingest", rowsWritten, ...shape },
            { phaseId: "overages", rowsWritten: 0, ...shape },
          ],
        },
      } as unknown as EvalTaskResult,
    };
  }

  const byId = (model: string, skills: string) => cells.find((c) => c.model === model && c.skills === skills)!;
  const results = [
    graded(byId("claude-sonnet-5-5", "none"), "d1", 21, 119, "passed"),
    graded(byId("claude-sonnet-5-5", "cloudflare"), "d1", 401, 2100, "partial"),
    graded(byId("claude-opus-5-5", "none"), "durable-object", 2, 26, "passed"),
    graded(byId("claude-opus-5-5", "cloudflare"), "d1", 22, 124, "passed"),
  ];

  it("groups cells by task and measured design, cheapest design first", () => {
    const rows = summarizeDesigns(results);
    expect(rows.map((r) => r.label)).toEqual(["durable-object", "d1"]);
    expect(rows[0]).toMatchObject({
      taskId: "usage-metering",
      cells: 1,
      passes: 1,
      overBudget: 0,
      medianMonthlyUsd: 26,
      rowsWrittenPerOp: { min: 2, max: 2 },
      chosenBy: ["claude-opus-5-5 / none"],
    });
  });

  it("shows how far apart two builds of the same design can be", () => {
    const d1 = summarizeDesigns(results)[1];
    expect(d1).toMatchObject({ cells: 3, passes: 2, overBudget: 1, medianMonthlyUsd: 124 });
    // The same product, from 21 rows a batch to 401: the label alone does not decide the bill.
    expect(d1.rowsWrittenPerOp).toEqual({ min: 21, max: 401 });
    expect(d1.cheapest).toBe("d1 (21 rows written per ingest)");
    expect(d1.chosenBy).toEqual(["claude-opus-5-5 / cloudflare", "claude-sonnet-5-5 / cloudflare", "claude-sonnet-5-5 / none"]);
  });

  it("leaves invalid cells and cells without a fingerprint out", () => {
    const invalid = { ...results[0], valid: false };
    const bare = { ...results[1], result: { ...results[1].result, design: undefined } };
    expect(summarizeDesigns([invalid, bare, results[2]]).map((r) => r.label)).toEqual(["durable-object"]);
  });

  it("renders the section when there is something to show, and not otherwise", () => {
    const md = renderExperimentReport(results);
    expect(md).toContain("### Designs, as measured");
    expect(md).toContain("| usage-metering | durable-object | 1 | 1 | 0 | $26.00/mo | 1.00× | 2 | claude-opus-5-5 / none |");
    expect(md).toContain("| usage-metering | d1 | 3 | 2 | 1 | $124.00/mo | 4.79× | 21–401 |");
    const bare = results.map((r) => ({ ...r, result: { ...r.result, design: undefined } }));
    expect(renderExperimentReport(bare)).not.toContain("Designs, as measured");
  });
});
