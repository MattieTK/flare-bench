import { describe, expect, it } from "vitest";
import {
  bootstrapMeanInterval,
  cellId,
  compareAxis,
  estimateAgentCostUsd,
  COST_BUDGET_RATIO,
  expandMatrix,
  isPassWithinBudget,
  passAtK,
  renderExperimentReport,
  resolveAxisValue,
  resolveModel,
  signTestPValue,
  summarizeVariants,
  wilsonInterval,
  type AgentTelemetry,
  type CellResult,
  type EvalTaskResult,
  type ExperimentCell,
  type ExperimentMatrix,
} from "@flare-bench/core";

const MATRIX: ExperimentMatrix = {
  id: "m1",
  tasks: ["task-a", "task-b"],
  harnesses: ["claude-code"],
  models: ["opus", "sonnet"],
  skills: ["none", "cloudflare"],
  trials: 3,
};

function fakeResult(
  cell: ExperimentCell,
  passed: boolean,
  score: number,
  agent: Partial<AgentTelemetry> | null = {},
): CellResult {
  const result = {
    id: cell.id,
    runId: cell.matrixId,
    taskId: cell.taskId,
    status: passed ? "passed" : "failed",
    score: {
      total: score,
      correctness: score,
      speed: score,
      resourceEfficiency: score,
      architecture: score,
      grade: "B",
      gatedByCorrectness: false,
    },
    resources: { estimatedCostPer1MOpsUsd: 2 },
  } as unknown as EvalTaskResult;
  return {
    cell,
    result,
    agent:
      agent === null
        ? null
        : {
            exit: "completed",
            wallMs: 600_000,
            turns: 40,
            toolCalls: 60,
            toolCallsByName: {},
            tokens: { input: 1000, output: 2000, cacheRead: 0, cacheWrite: 0 },
            costUsd: 1,
            costSource: "harness",
            skillsInvoked: [],
            ...agent,
          },
    startedAt: "2026-12-09T00:00:00.000Z",
    finishedAt: "2026-12-09T00:10:00.000Z",
  };
}

describe("experiment matrix expansion", () => {
  it("expands task x harness x model x skills x trials with stable ids", () => {
    const { cells, skipped } = expandMatrix(MATRIX);
    expect(skipped).toEqual([]);
    expect(cells).toHaveLength(2 * 1 * 2 * 2 * 3);
    expect(new Set(cells.map((c) => c.id)).size).toBe(cells.length);
    expect(cells.every((c) => c.model.startsWith("claude-"))).toBe(true);
    expect(
      cellId(
        {
          taskId: "task-a",
          harness: "claude-code",
          model: "claude-opus-5-5",
          skills: "none",
        },
        2,
      ),
    ).toBe("task-a~claude-code~claude-opus-5-5~none~t2");
  });

  it("orders trial-major so an interrupted run stays balanced across variants", () => {
    const { cells } = expandMatrix(MATRIX);
    const variantsPerTrial = 2 * 2 * 2;
    expect(cells.slice(0, variantsPerTrial).every((c) => c.trial === 1)).toBe(
      true,
    );
    const firstBlock = cells.slice(0, 4);
    expect(new Set(firstBlock.map((c) => c.taskId))).toEqual(
      new Set(["task-a"]),
    );
    expect(new Set(firstBlock.map((c) => `${c.model}/${c.skills}`)).size).toBe(
      4,
    );
  });

  it("is deterministic per seed and reshuffles variant order across seeds", () => {
    const a = expandMatrix({ ...MATRIX, seed: 11 }).cells.map((c) => c.id);
    const b = expandMatrix({ ...MATRIX, seed: 11 }).cells.map((c) => c.id);
    const orders = new Set(
      [1, 2, 3, 4, 5, 6].map((seed) =>
        expandMatrix({ ...MATRIX, seed })
          .cells.map((c) => c.id)
          .join("|"),
      ),
    );
    expect(a).toEqual(b);
    expect(orders.size).toBeGreaterThan(1);
  });

  it("skips harness/model/skills combinations that cannot run, with reasons", () => {
    const { cells, skipped } = expandMatrix({
      ...MATRIX,
      harnesses: ["claude-code", "reference"],
      models: ["opus", "gpt-6.2-sol"],
      trials: 1,
    });
    expect(
      cells.some((c) => c.harness === "claude-code" && c.model === "gpt-6.2-sol"),
    ).toBe(false);
    expect(
      cells.some((c) => c.harness === "reference" && c.skills === "cloudflare"),
    ).toBe(false);
    expect(skipped.map((s) => s.reason)).toEqual(
      expect.arrayContaining([
        "Claude Code cannot drive openai models",
        "the reference harness runs no agent, so skills do not apply",
      ]),
    );
  });

  it("applies exclude rules, matching model aliases", () => {
    const { cells } = expandMatrix({
      ...MATRIX,
      exclude: [{ taskId: "task-b", model: "sonnet" }],
    });
    expect(
      cells.some(
        (c) => c.taskId === "task-b" && c.model === "claude-sonnet-5-5",
      ),
    ).toBe(false);
    expect(cells).toHaveLength(24 - 6);
  });

  it("rejects unknown harnesses and skills variants", () => {
    expect(() =>
      expandMatrix({ ...MATRIX, harnesses: ["nope" as "codex"] }),
    ).toThrow(/Unknown harness/);
    expect(() => expandMatrix({ ...MATRIX, skills: ["nope"] })).toThrow(
      /Unknown skills variant/,
    );
  });
});

describe("model registry and agent cost", () => {
  it("resolves aliases and passes unknown ids through with an inferred vendor", () => {
    expect(resolveModel("opus").id).toBe("claude-opus-5-5");
    expect(resolveModel("claude-sonnet-5-5").label).toBe("Claude Sonnet 5.5");
    const unknown = resolveModel("gemini-4-neon");
    expect(unknown).toMatchObject({ id: "gemini-4-neon", vendor: "google" });
    expect(unknown.pricing).toBeUndefined();
  });

  it("prices a session from tokens and refuses to guess missing rates", () => {
    const sonnet = resolveModel("sonnet").pricing;
    expect(
      estimateAgentCostUsd(
        { input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheWrite: 0 },
        sonnet,
      ),
    ).toBeCloseTo(2 + 1 + 0.2, 6);
    expect(
      estimateAgentCostUsd(
        { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        undefined,
      ),
    ).toBeNull();
    // Haiku has no published cache-read rate here: cached usage must not price as free.
    expect(
      estimateAgentCostUsd(
        { input: 10, output: 10, cacheRead: 500, cacheWrite: 0 },
        resolveModel("haiku").pricing,
      ),
    ).toBeNull();
  });
});

describe("statistics", () => {
  it("computes Wilson intervals that stay in range at the extremes", () => {
    const none = wilsonInterval(0, 5);
    const all = wilsonInterval(5, 5);
    expect(none.low).toBe(0);
    expect(none.high).toBeGreaterThan(0.3);
    expect(all.high).toBeCloseTo(1, 10);
    expect(all.low).toBeLessThan(0.7);
    const half = wilsonInterval(50, 100);
    expect(half.low).toBeCloseTo(0.404, 2);
    expect(half.high).toBeCloseTo(0.596, 2);
  });

  it("computes unbiased pass@k", () => {
    expect(passAtK(0, 5, 3)).toBe(0);
    expect(passAtK(5, 5, 1)).toBe(1);
    expect(passAtK(2, 4, 1)).toBeCloseTo(0.5, 10);
    // 1 - C(2,2)/C(4,2) = 1 - 1/6
    expect(passAtK(2, 4, 2)).toBeCloseTo(5 / 6, 10);
    expect(passAtK(1, 3, 3)).toBe(1);
  });

  it("runs an exact two-sided sign test", () => {
    expect(signTestPValue([])).toBe(1);
    expect(signTestPValue([0, 0])).toBe(1);
    // 6 of 6 positive: 2 * (1/64)
    expect(signTestPValue([1, 2, 3, 1, 2, 3])).toBeCloseTo(2 / 64, 10);
    expect(signTestPValue([1, -1, 2, -2])).toBe(1);
  });

  it("bootstraps a deterministic interval around the mean", () => {
    const values = [60, 70, 80, 90, 100];
    const a = bootstrapMeanInterval(values, { seed: 3 });
    const b = bootstrapMeanInterval(values, { seed: 3 });
    expect(a).toEqual(b);
    expect(a.low).toBeLessThan(80);
    expect(a.high).toBeGreaterThan(80);
    expect(a.low).toBeGreaterThanOrEqual(60);
    expect(a.high).toBeLessThanOrEqual(100);
  });
});

describe("variant summaries and paired comparisons", () => {
  // Opus: skills flip task-b from 0/3 to 3/3. Sonnet: task-a 1/3 -> 2/3, task-b never passes.
  const passesBy: Record<string, number> = {
    "task-a|claude-opus-5-5|none": 3,
    "task-a|claude-opus-5-5|cloudflare": 3,
    "task-b|claude-opus-5-5|none": 0,
    "task-b|claude-opus-5-5|cloudflare": 3,
    "task-a|claude-sonnet-5-5|none": 1,
    "task-a|claude-sonnet-5-5|cloudflare": 2,
    "task-b|claude-sonnet-5-5|none": 0,
    "task-b|claude-sonnet-5-5|cloudflare": 0,
  };
  const results = expandMatrix(MATRIX).cells.map((cell) => {
    const passed =
      cell.trial <= passesBy[`${cell.taskId}|${cell.model}|${cell.skills}`];
    return fakeResult(cell, passed, passed ? 90 : 30, {
      costUsd: cell.skills === "cloudflare" ? 1.5 : 1,
      wallMs: cell.skills === "cloudflare" ? 480_000 : 600_000,
    });
  });

  it("summarizes each variant with intervals, pass@k and cost per pass", () => {
    const rows = summarizeVariants(results);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({
      model: "claude-opus-5-5",
      skills: "cloudflare",
      cells: 6,
      tasks: 2,
      passes: 6,
      passRate: 1,
      k: 3,
    });
    const opusNone = rows.find(
      (r) => r.model === "claude-opus-5-5" && r.skills === "none",
    )!;
    expect(opusNone.passRate).toBe(0.5);
    expect(opusNone.passAt1).toBe(0.5);
    expect(opusNone.agentCostPerPassUsd).toBeCloseTo(6 / 3, 10);
    expect(opusNone.meanAppCostPer1M).toBe(2);

    const sonnetNone = rows.find(
      (r) => r.model === "claude-sonnet-5-5" && r.skills === "none",
    )!;
    // task-a: 1 of 3 -> pass@3 = 1; task-b: 0 of 3 -> 0
    expect(sonnetNone.passAt1).toBeCloseTo((1 / 3 + 0) / 2, 10);
    expect(sonnetNone.passAtK).toBe(0.5);
    expect(sonnetNone.agentCostPerPassUsd).toBeCloseTo(6, 10);
  });

  it("leaves cost per pass unknown when any cell did not report a cost", () => {
    const patched = results.map((r, i) =>
      i === 0 ? { ...r, agent: { ...r.agent!, costUsd: null } } : r,
    );
    const affected = summarizeVariants(patched).find(
      (v) => v.key === `${patched[0].cell.harness}~${patched[0].cell.model}~${patched[0].cell.skills}`,
    )!;
    expect(affected.agentCostPerPassUsd).toBeNull();
    expect(affected.meanAgentCostUsd).not.toBeNull();
  });

  it("pairs skills on/off by task and model", () => {
    const cmp = compareAxis(results, "skills", "none", "cloudflare");
    expect(cmp.pairs).toBe(4);
    // deltas: opus a 0, opus b +1, sonnet a +1/3, sonnet b 0
    expect(cmp.passRateDelta).toBeCloseTo((0 + 1 + 1 / 3 + 0) / 4, 10);
    expect(cmp.gained).toEqual(["task-b (claude-code / claude-opus-5-5)"]);
    expect(cmp.lost).toEqual([]);
    expect(cmp.agentCostDelta).toBeCloseTo(0.5, 10);
    expect(cmp.wallMsDelta).toBeCloseTo(-120_000, 6);
    expect(cmp.scoreDelta).toBeGreaterThan(0);
    expect(cmp.perPair).toHaveLength(4);
  });

  it("pairs models while holding skills fixed, and drops unpaired tasks", () => {
    const withoutSonnetB = results.filter(
      (r) =>
        !(r.cell.taskId === "task-b" && r.cell.model === "claude-sonnet-5-5"),
    );
    const cmp = compareAxis(
      withoutSonnetB,
      "model",
      "claude-sonnet-5-5",
      "claude-opus-5-5",
    );
    expect(cmp.pairs).toBe(2);
    expect(cmp.perPair.every((p) => p.taskId === "task-a")).toBe(true);
  });

  it("reads a comparison's names as the results have them, and refuses one no cell has", () => {
    // The plan was written with aliases; the cells carry full ids.
    expect(resolveAxisValue(results, "model", "sonnet")).toBe("claude-sonnet-5-5");
    expect(resolveAxisValue(results, "model", "opus-5.5")).toBe("claude-opus-5-5");
    expect(resolveAxisValue(results, "model", "claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(resolveAxisValue(results, "skills", "cloudflare")).toBe("cloudflare");
    // A part of a name, when only one value has it.
    expect(resolveAxisValue(results, "skills", "cloud")).toBe("cloudflare");
    expect(resolveAxisValue(results, "harness", "claude")).toBe("claude-code");
    expect(() => resolveAxisValue(results, "model", "claude")).toThrow(/could be any of claude-opus-5-5, claude-sonnet-5-5/);
    expect(() => resolveAxisValue(results, "model", "haiku")).toThrow(/no cell in these results has the model "haiku". They have: claude-opus-5-5, claude-sonnet-5-5/);
    expect(() => resolveAxisValue(results, "skills", "plugin")).toThrow(/They have: cloudflare, none/);
    expect(() => resolveAxisValue([], "skills", "none")).toThrow(/There are no cells$/);

    const byAlias = compareAxis(
      results,
      "model",
      resolveAxisValue(results, "model", "sonnet"),
      resolveAxisValue(results, "model", "opus"),
    );
    expect(byAlias.pairs).toBe(4);
    // What the aliases used to give: a comparison of nothing with nothing.
    expect(compareAxis(results, "model", "sonnet", "opus").pairs).toBe(0);
  });

  it("renders a markdown report with the leaderboard and comparison", () => {
    const md = renderExperimentReport(results, [
      compareAxis(results, "skills", "none", "cloudflare"),
    ]);
    expect(md).toContain("| claude-code | claude-opus-5-5 | cloudflare | 6 | 100%");
    expect(md).toContain("### skills: cloudflare vs none");
    expect(md).toContain("Newly passing: task-b (claude-code / claude-opus-5-5)");
  });

  it("handles reference cells that have no agent telemetry", () => {
    const { cells } = expandMatrix({
      id: "ref",
      tasks: ["task-a"],
      harnesses: ["reference"],
      models: ["reference"],
      skills: ["none"],
      trials: 1,
    });
    const [row] = summarizeVariants([fakeResult(cells[0], true, 97, null)]);
    expect(row.medianWallMs).toBeNull();
    expect(row.agentCostPerPassUsd).toBeNull();
    expect(row.meanScore).toBe(97);
  });
});

describe("passing within the cost budget", () => {
  const cell = (taskId: string, skills: string, trial = 1): ExperimentCell => ({
    taskId,
    harness: "claude-code",
    model: "claude-opus-5-5",
    skills,
    id: `${taskId}~claude-code~claude-opus-5-5~${skills}~t${trial}`,
    matrixId: "m1",
    trial,
    budget: { maxWallMs: 60_000 },
  });
  const costed = (c: ExperimentCell, passed: boolean, ratio: number | null): CellResult => {
    const r = fakeResult(c, passed, passed ? 95 : 40);
    if (ratio !== null) {
      (r.result as { efficiency?: unknown }).efficiency = { costRatio: ratio, costScore: 50 };
    }
    return r;
  };

  it("needs a pass and a compared bill at or under the budget", () => {
    const c = cell("task-a", "none");
    expect(isPassWithinBudget(costed(c, true, 1.0))).toBe(true);
    expect(isPassWithinBudget(costed(c, true, COST_BUDGET_RATIO))).toBe(true);
    expect(isPassWithinBudget(costed(c, true, 2.5))).toBe(false);
    expect(isPassWithinBudget(costed(c, false, 1.0))).toBe(false);
    expect(isPassWithinBudget(costed(c, true, null))).toBe(false);
    expect(isPassWithinBudget(costed(c, true, 2.5), 3)).toBe(true);
  });

  it("summarizes budget passes over costed cells and the median bill of passes", () => {
    const [row] = summarizeVariants([
      costed(cell("task-a", "none", 1), true, 1.2),
      costed(cell("task-a", "none", 2), true, 2.6),
      costed(cell("task-b", "none", 1), true, 3.0),
      costed(cell("task-b", "none", 2), false, 1.0),
      costed(cell("task-b", "none", 3), true, null),
    ]);
    expect(row.passes).toBe(4);
    expect(row.costedCells).toBe(4);
    expect(row.passesWithinBudget).toBe(1);
    expect(row.budgetPassRate).toBe(0.25);
    expect(row.medianCostRatio).toBe(2.6);
  });

  it("leaves the budget columns empty when nothing was costed", () => {
    const [row] = summarizeVariants([costed(cell("task-a", "none"), true, null)]);
    expect(row.budgetPassRate).toBeNull();
    expect(row.medianCostRatio).toBeNull();
    const report = renderExperimentReport([costed(cell("task-a", "none"), true, null)]);
    expect(report).toContain(`Pass within ${COST_BUDGET_RATIO}× bill`);
    expect(report).toMatch(/\| 100% \(.*?\) \| — \| — \|/);
  });

  it("renders the budget pass rate and compares it across an axis", () => {
    const results = [
      costed(cell("task-a", "none"), true, 2.8),
      costed(cell("task-a", "cloudflare"), true, 1.2),
      costed(cell("task-b", "none"), true, 2.4),
      costed(cell("task-b", "cloudflare"), true, 2.0),
    ];
    const comparison = compareAxis(results, "skills", "none", "cloudflare");
    expect(comparison.costRatioDelta).toBeCloseTo(-1.0, 6);
    expect(comparison.budgetPassRateDelta).toBeCloseTo(0.5, 6);
    const report = renderExperimentReport(results, [comparison]);
    expect(report).toContain("| 50% (1/2) | 1.60× |");
    expect(report).toContain("| 0% (0/2) | 2.60× |");
    expect(report).toContain("app bill -1.00× reference, passes within budget +50 pts");
  });
});

