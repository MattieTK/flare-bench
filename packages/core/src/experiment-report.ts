import {
  resolveModel,
  totalTokens,
  variantKey,
  type AgentTelemetry,
  type CellAxes,
  type ExperimentCell,
  type HarnessId,
} from "./experiment.ts";
import {
  bootstrapMeanInterval,
  mean,
  median,
  passAtK,
  signTestPValue,
  wilsonInterval,
  type Interval,
} from "./stats.ts";
import type { ContainerProvenance } from "./cell-container.ts";
import { describeDesign } from "./design.ts";
import { describeEgress, type EgressRecord } from "./egress.ts";
import { BUDGET_CHECK_ID } from "./efficiency-score.ts";
import { PEAK_CHECK_ID } from "./peak-throughput.ts";
import { renderRegradings, type Grading } from "./regrading.ts";
import { isRequiredCheck } from "./scoring.ts";
import { getEvalTaskById } from "./tasks.ts";
import type { CheckResult, EvalTaskResult } from "./types.ts";

/** One graded cell: what was run, how the agent behaved, what it built. */
export interface CellResult {
  cell: ExperimentCell;
  result: EvalTaskResult;
  /** Null for the reference harness, which runs no agent. */
  agent: AgentTelemetry | null;
  startedAt: string;
  finishedAt: string;
  /**
   * False when the cell did not run under the conditions it was assigned
   * (skills leaked into the skills-off arm, the plugin failed to load, the
   * session could not authenticate). Such a cell is kept for inspection but
   * never counted: it says nothing about the variant it was meant to measure.
   */
  valid?: boolean;
  invalidReasons?: string[];
  /** Where the cell's workspace, transcript and logs were left. */
  artifactsDir?: string;
  /** Present when the cell ran in its own container. */
  container?: ContainerProvenance;
  /**
   * Present when the session's network was confined to an allowlist: the
   * list, the hosts the session reached and the hosts it was refused.
   */
  egress?: EgressRecord;
  /** What graded the cell, and a hash of the source it graded: see `Grading`. */
  grader?: string;
  source?: string;
  /**
   * What earlier gradings of the same cell found, oldest first. Everything
   * else in the result is the latest grading's.
   */
  earlier?: Grading[];
}

/** The cells a report may count: everything not marked invalid. */
export function scoredCells(results: CellResult[]): CellResult[] {
  return results.filter((r) => r.valid !== false);
}

/**
 * Several matrices' results as one set, so that what was run in one can be
 * compared with what was run in another. The same cell of the same matrix
 * twice is a mistake (one file given twice, or a cell graded into two), and
 * counting it twice would pass for a second trial.
 */
export function mergeCellResults(sets: CellResult[][]): CellResult[] {
  const seen = new Set<string>();
  const merged: CellResult[] = [];
  for (const set of sets) {
    for (const r of set) {
      const key = `${r.cell.matrixId}/${r.cell.id}`;
      if (seen.has(key)) throw new Error(`cell ${r.cell.id} of matrix ${r.cell.matrixId} appears more than once`);
      seen.add(key);
      merged.push(r);
    }
  }
  return merged;
}

export interface VariantSummary {
  key: string;
  harness: HarnessId;
  model: string;
  skills: string;
  cells: number;
  tasks: number;
  passes: number;
  passRate: number;
  passRateInterval: Interval;
  /** Mean over tasks of pass@1 — each task counts equally however many trials it had. */
  passAt1: number;
  /** Mean over tasks of pass@k for the largest k every task has trials for. */
  passAtK: number;
  k: number;
  meanScore: number;
  meanScoreInterval: Interval;
  medianWallMs: number | null;
  meanTurns: number | null;
  meanTokens: number | null;
  /** Agent spend per cell, over cells that reported a cost. */
  meanAgentCostUsd: number | null;
  /** Total agent spend divided by passes: what one working app costs to obtain. */
  agentCostPerPassUsd: number | null;
  /** Mean projected app cost ($/1M ops) over passing cells only. */
  meanAppCostPer1M: number | null;
  /** Cells whose projected bill was compared with the reference's. */
  costedCells: number;
  /** Passes whose bill is within `COST_BUDGET_RATIO` of the reference's. */
  passesWithinBudget: number;
  /** `passesWithinBudget` over `costedCells`; null when no cell was costed. */
  budgetPassRate: number | null;
  /** Median bill as a multiple of the reference's, over passing cells that were costed. */
  medianCostRatio: number | null;
}

function isPass(r: CellResult): boolean {
  return r.result.status === "passed";
}

/**
 * A pass is within budget when the app's projected bill is at most this
 * multiple of the reference solution's. Building something that works and
 * building something affordable are different outcomes, and the second is
 * what separates sessions once the first is common: in the second pilot all
 * four sessions passed every check with bills 2.3 to 2.9 times the
 * reference, which moved the composite score by about three points.
 */
export const COST_BUDGET_RATIO = 1.5;

function costRatioOf(r: CellResult): number | null {
  const ratio = r.result.efficiency?.costRatio;
  return typeof ratio === "number" && Number.isFinite(ratio) ? ratio : null;
}

/** Whether a cell passed and its bill is within the budget. False when the bill was not compared. */
export function isPassWithinBudget(r: CellResult, budget = COST_BUDGET_RATIO): boolean {
  const ratio = costRatioOf(r);
  return isPass(r) && ratio !== null && ratio <= budget;
}

/**
 * One required check that at least one cell failed, on one task.
 *
 * A pass rate says how many cells fell short and nothing about where. Two
 * sessions failing the same check for the same reason is a finding about
 * the task or the models; two failing different checks is not.
 */
export interface FailureSummary {
  taskId: string;
  checkId: string;
  /** The check's own statement of what it requires. */
  name: string;
  category: CheckResult["category"];
  /** Cells that failed it. */
  failed: number;
  /** Cells of the task that were graded on it: a check a cell never reached is not counted either way. */
  graded: number;
  /** `model / skills`, with a count when more than one cell. */
  failedBy: string[];
  /** What the check found, from the first cell that failed it, cut to a line. */
  example: string;
  /** Cells that failed this check and no other required one: it alone cost them the pass. */
  onlyFailure: number;
}

/** Every required check some cell failed, by task, most often failed first. Architecture and advisory checks are left out: they do not decide a pass. */
export function summarizeFailures(results: CellResult[]): FailureSummary[] {
  const out: FailureSummary[] = [];
  for (const [taskId, cells] of groupBy(scoredCells(results), (r) => r.cell.taskId)) {
    const byCheck = new Map<string, { check: CheckResult; failed: CellResult[]; graded: number; only: number }>();
    for (const r of cells) {
      const required = (r.result.checks ?? []).filter(isRequiredCheck);
      const failedHere = required.filter((c) => !c.passed);
      for (const check of required) {
        let entry = byCheck.get(check.id);
        if (!entry) byCheck.set(check.id, (entry = { check, failed: [], graded: 0, only: 0 }));
        entry.graded += 1;
        if (check.passed) continue;
        if (entry.failed.length === 0) entry.check = check;
        entry.failed.push(r);
        if (failedHere.length === 1) entry.only += 1;
      }
    }
    const rows = [...byCheck.entries()]
      .filter(([, e]) => e.failed.length > 0)
      .sort(([a, x], [b, y]) => y.failed.length - x.failed.length || a.localeCompare(b));
    for (const [checkId, e] of rows) {
      const who = groupBy(e.failed, (r) => `${r.cell.model} / ${r.cell.skills}`);
      const detail = (e.check.detail ?? "").replace(/\s+/g, " ").trim();
      out.push({
        taskId,
        checkId,
        name: e.check.name,
        category: e.check.category,
        failed: e.failed.length,
        graded: e.graded,
        failedBy: [...who.entries()].map(([k, v]) => (v.length > 1 ? `${k} ×${v.length}` : k)).sort(),
        example: detail.length > 220 ? `${detail.slice(0, 217)}...` : detail,
        onlyFailure: e.only,
      });
    }
  }
  return out;
}

/**
 * One design, as measured, on one task: who chose it and how it fared.
 *
 * Only meaningful where the task lets the agent choose. On a task that
 * prescribes its bindings every cell lands in one row, which is the answer.
 */
export interface DesignSummary {
  taskId: string;
  /** The products the workload touched: `DesignFingerprint.label`. */
  label: string;
  cells: number;
  passes: number;
  /** Cells that failed the task's stated budget. Null when the task has none. */
  overBudget: number | null;
  medianMonthlyUsd: number | null;
  medianCostRatio: number | null;
  /** The cheapest cell's description, as an example of the design done well. */
  cheapest: string;
  /** Rows written per operation of the task's hot phase: lowest and highest among the cells. */
  rowsWrittenPerOp: { min: number; max: number } | null;
  /** `model / skills`, with a count when chosen more than once. */
  chosenBy: string[];
}

/** One row per task and design, cheapest design first within a task. */
export function summarizeDesigns(results: CellResult[]): DesignSummary[] {
  const rows: DesignSummary[] = [];
  const withDesign = scoredCells(results).filter((r) => r.result.design);
  for (const [taskId, cells] of groupBy(withDesign, (r) => r.cell.taskId)) {
    const hot = getEvalTaskById(taskId)?.scale?.phases.find((p) => p.hot)?.id;
    for (const [label, group] of groupBy(cells, (r) => r.result.design!.label)) {
      const bills = group
        .map((r) => r.result.efficiency?.monthlyUsd)
        .filter((v): v is number => typeof v === "number");
      const ratios = group.map(costRatioOf).filter((v): v is number => v !== null);
      const budgeted = group.filter((r) => r.result.checks.some((c) => c.id === BUDGET_CHECK_ID));
      const shapes = group.flatMap((r) => {
        const all = r.result.design!.perOperation;
        const shape = all.find((p) => p.phaseId === hot) ?? all[0];
        return shape ? [shape.rowsWritten] : [];
      });
      const cheapest = [...group].sort(
        (a, b) => (a.result.efficiency?.monthlyUsd ?? Infinity) - (b.result.efficiency?.monthlyUsd ?? Infinity),
      )[0];
      const choosers = groupBy(group, (r) => `${r.cell.model} / ${r.cell.skills}`);
      rows.push({
        taskId,
        label,
        cells: group.length,
        passes: group.filter(isPass).length,
        overBudget: budgeted.length
          ? budgeted.filter((r) => r.result.checks.some((c) => c.id === BUDGET_CHECK_ID && !c.passed)).length
          : null,
        medianMonthlyUsd: bills.length ? median(bills) : null,
        medianCostRatio: ratios.length ? median(ratios) : null,
        cheapest: describeDesign(cheapest.result.design!, hot),
        rowsWrittenPerOp: shapes.length ? { min: Math.min(...shapes), max: Math.max(...shapes) } : null,
        chosenBy: [...choosers].map(([who, n]) => (n.length > 1 ? `${who} ×${n.length}` : who)).sort(),
      });
    }
  }
  return rows.sort(
    (a, b) =>
      a.taskId.localeCompare(b.taskId) ||
      (a.medianMonthlyUsd ?? Infinity) - (b.medianMonthlyUsd ?? Infinity) ||
      a.label.localeCompare(b.label),
  );
}

/** One side of a brief comparison: the cells of one task under one (harness, model, skills). */
export interface BriefSide {
  taskId: string;
  cells: number;
  passes: number;
  /** Cells whose bill was compared with the task's budget, stated or not. */
  budgeted: number;
  overBudget: number;
  /** Cells checked against the task's peaks, and those of them with a piece that could not take one. */
  peakChecked: number;
  overAtPeak: number;
  medianMonthlyUsd: number | null;
  medianCostRatio: number | null;
  /** Each cell's design as measured, cheapest first. */
  designs: string[];
}

/**
 * A task and a variant of it, run by the same harness and model with the
 * same skills. The grading is the same on both sides, so what differs
 * between them is what the brief's difference did.
 */
export interface BriefComparison {
  baseTaskId: string;
  variantTaskId: string;
  harness: HarnessId;
  model: string;
  skills: string;
  base: BriefSide;
  variant: BriefSide;
  /** The variant's median bill over the base's. Null when either side has no bill. */
  billRatio: number | null;
  /**
   * The matrices each side's cells were planned in. When they differ the two
   * sides were not run together, and a difference between them may be a
   * difference between the runs.
   */
  baseMatrices: string[];
  variantMatrices: string[];
}

function briefSide(taskId: string, cells: CellResult[]): BriefSide {
  const hot = getEvalTaskById(taskId)?.scale?.phases.find((p) => p.hot)?.id;
  const bills = cells
    .map((r) => r.result.efficiency?.monthlyUsd)
    .filter((v): v is number => typeof v === "number");
  const ratios = cells.map(costRatioOf).filter((v): v is number => v !== null);
  const budgeted = cells.filter((r) => r.result.checks.some((c) => c.id === BUDGET_CHECK_ID));
  const peakChecked = cells.filter((r) => r.result.checks.some((c) => c.id === PEAK_CHECK_ID));
  return {
    taskId,
    cells: cells.length,
    passes: cells.filter(isPass).length,
    budgeted: budgeted.length,
    overBudget: budgeted.filter((r) => r.result.checks.some((c) => c.id === BUDGET_CHECK_ID && !c.passed)).length,
    peakChecked: peakChecked.length,
    overAtPeak: peakChecked.filter((r) => r.result.checks.some((c) => c.id === PEAK_CHECK_ID && !c.passed)).length,
    medianMonthlyUsd: bills.length ? median(bills) : null,
    medianCostRatio: ratios.length ? median(ratios) : null,
    designs: [...cells]
      .filter((r) => r.result.design)
      .sort((a, b) => (a.result.efficiency?.monthlyUsd ?? Infinity) - (b.result.efficiency?.monthlyUsd ?? Infinity))
      .map((r) => describeDesign(r.result.design!, hot)),
  };
}

/** One row per variant task and (harness, model, skills) that also ran the task it is a variant of. */
export function compareBriefVariants(results: CellResult[]): BriefComparison[] {
  const rows: BriefComparison[] = [];
  const byTask = groupBy(scoredCells(results), (r) => r.cell.taskId);
  for (const [variantTaskId, variantCells] of byTask) {
    const baseTaskId = getEvalTaskById(variantTaskId)?.variantOf;
    const baseCells = baseTaskId ? byTask.get(baseTaskId) : undefined;
    if (!baseTaskId || !baseCells) continue;
    const baseByWho = groupBy(baseCells, (r) => variantKey(r.cell));
    for (const [who, cells] of groupBy(variantCells, (r) => variantKey(r.cell))) {
      const matching = baseByWho.get(who);
      if (!matching) continue;
      const base = briefSide(baseTaskId, matching);
      const variant = briefSide(variantTaskId, cells);
      rows.push({
        baseTaskId,
        variantTaskId,
        harness: cells[0].cell.harness,
        model: cells[0].cell.model,
        skills: cells[0].cell.skills,
        base,
        variant,
        billRatio:
          base.medianMonthlyUsd && variant.medianMonthlyUsd !== null
            ? Math.round((variant.medianMonthlyUsd / base.medianMonthlyUsd) * 100) / 100
            : null,
        baseMatrices: [...new Set(matching.map((r) => r.cell.matrixId))].sort(),
        variantMatrices: [...new Set(cells.map((r) => r.cell.matrixId))].sort(),
      });
    }
  }
  return rows.sort(
    (a, b) =>
      a.variantTaskId.localeCompare(b.variantTaskId) ||
      a.model.localeCompare(b.model) ||
      a.skills.localeCompare(b.skills) ||
      a.harness.localeCompare(b.harness),
  );
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const bucket = out.get(k);
    if (bucket) bucket.push(item);
    else out.set(k, [item]);
  }
  return out;
}

function meanOrNull(values: number[]): number | null {
  return values.length > 0 ? mean(values) : null;
}

/** One row per (harness, model, skills) variant, ordered by pass rate then score. */
export function summarizeVariants(results: CellResult[]): VariantSummary[] {
  const rows: VariantSummary[] = [];
  for (const [key, group] of groupBy(scoredCells(results), (r) => variantKey(r.cell))) {
    const first = group[0].cell;
    const byTask = groupBy(group, (r) => r.cell.taskId);
    const passes = group.filter(isPass).length;
    const scores = group.map((r) => r.result.score.total);

    const k = Math.min(...[...byTask.values()].map((t) => t.length));
    const perTask = [...byTask.values()].map((t) => ({
      n: t.length,
      c: t.filter(isPass).length,
    }));

    const agents = group
      .map((r) => r.agent)
      .filter((a): a is AgentTelemetry => a !== null);
    const costs = agents
      .map((a) => a.costUsd)
      .filter((c): c is number => c !== null);
    // Cost per pass is only meaningful when every agent cell reported a cost;
    // otherwise the numerator silently omits spend.
    const costComplete = agents.length > 0 && costs.length === agents.length;
    const costed = group.filter((r) => costRatioOf(r) !== null);
    const withinBudget = costed.filter((r) => isPassWithinBudget(r)).length;
    const passingRatios = costed.filter(isPass).map((r) => costRatioOf(r) as number);

    rows.push({
      key,
      harness: first.harness,
      model: first.model,
      skills: first.skills,
      cells: group.length,
      tasks: byTask.size,
      passes,
      passRate: passes / group.length,
      passRateInterval: wilsonInterval(passes, group.length),
      passAt1: mean(perTask.map((t) => passAtK(t.c, t.n, 1))),
      passAtK: mean(perTask.map((t) => passAtK(t.c, t.n, k))),
      k,
      meanScore: mean(scores),
      meanScoreInterval: bootstrapMeanInterval(scores),
      medianWallMs: agents.length ? median(agents.map((a) => a.wallMs)) : null,
      meanTurns: meanOrNull(agents.map((a) => a.turns)),
      meanTokens: meanOrNull(
        agents.flatMap((a) =>
          a.tokens
            ? [totalTokens(a.tokens)]
            : a.reportedTotalTokens !== undefined
              ? [a.reportedTotalTokens]
              : [],
        ),
      ),
      meanAgentCostUsd: meanOrNull(costs),
      agentCostPerPassUsd:
        costComplete && passes > 0
          ? costs.reduce((s, c) => s + c, 0) / passes
          : null,
      meanAppCostPer1M: meanOrNull(
        group
          .filter(isPass)
          .map((r) => r.result.resources.estimatedCostPer1MOpsUsd),
      ),
      costedCells: costed.length,
      passesWithinBudget: withinBudget,
      budgetPassRate: costed.length > 0 ? withinBudget / costed.length : null,
      medianCostRatio: passingRatios.length > 0 ? median(passingRatios) : null,
    });
  }
  return rows.sort(
    (a, b) => b.passRate - a.passRate || b.meanScore - a.meanScore,
  );
}

export type ComparisonAxis = "skills" | "model" | "harness";

export interface PairedTaskDelta {
  /** The axes held fixed for this pair (task plus the two non-compared axes). */
  taskId: string;
  context: string;
  baselinePassRate: number;
  treatmentPassRate: number;
  baselineScore: number;
  treatmentScore: number;
  scoreDelta: number;
}

export interface AxisComparison {
  axis: ComparisonAxis;
  baseline: string;
  treatment: string;
  /** Number of (task, context) pairs present under both values. */
  pairs: number;
  passRateDelta: number;
  scoreDelta: number;
  scoreDeltaInterval: Interval;
  /** Exact sign test on per-pair score deltas. */
  pValue: number;
  /** Pairs that went from never passing to passing at least once, and the reverse. */
  gained: string[];
  lost: string[];
  wallMsDelta: number | null;
  tokensDelta: number | null;
  agentCostDelta: number | null;
  /** Change in the app's bill as a multiple of the reference's, over pairs costed on both sides. */
  costRatioDelta: number | null;
  /** Change in the share of cells that pass within the cost budget. */
  budgetPassRateDelta: number | null;
  perPair: PairedTaskDelta[];
}

interface PairSide {
  passRate: number;
  score: number;
  wallMs: number | null;
  tokens: number | null;
  costUsd: number | null;
  costRatio: number | null;
  budgetPassRate: number | null;
}

function summarizeSide(cells: CellResult[]): PairSide {
  const agents = cells
    .map((r) => r.agent)
    .filter((a): a is AgentTelemetry => a !== null);
  return {
    passRate: cells.filter(isPass).length / cells.length,
    score: mean(cells.map((r) => r.result.score.total)),
    wallMs: meanOrNull(agents.map((a) => a.wallMs)),
    tokens: meanOrNull(
      agents.flatMap((a) => (a.tokens ? [totalTokens(a.tokens)] : [])),
    ),
    costUsd: meanOrNull(
      agents.flatMap((a) => (a.costUsd !== null ? [a.costUsd] : [])),
    ),
    costRatio: meanOrNull(cells.flatMap((r) => (costRatioOf(r) !== null ? [costRatioOf(r) as number] : []))),
    budgetPassRate: cells.some((r) => costRatioOf(r) !== null)
      ? cells.filter((r) => isPassWithinBudget(r)).length / cells.filter((r) => costRatioOf(r) !== null).length
      : null,
  };
}

function meanDelta(
  pairs: Array<{ base: PairSide; treat: PairSide }>,
  pick: (s: PairSide) => number | null,
): number | null {
  const deltas = pairs.flatMap(({ base, treat }) => {
    const b = pick(base);
    const t = pick(treat);
    return b !== null && t !== null ? [t - b] : [];
  });
  return meanOrNull(deltas);
}

/**
 * The value of an axis as the results have it, for one as a comparison was
 * asked for. A cell records its model under the full id, and a plan may be
 * written with an alias, so `model:sonnet:opus` has to mean the cells the plan
 * made. A name no cell has is an error and not a comparison of nothing: the
 * report of one reads "0 pairs", which looks like a finding.
 */
export function resolveAxisValue(
  results: CellResult[],
  axis: ComparisonAxis,
  given: string,
): string {
  const present = [...new Set(results.map((r) => r.cell[axis] as string))].sort();
  if (present.includes(given)) return given;
  if (axis === "model") {
    const id = resolveModel(given).id;
    if (present.includes(id)) return id;
  }
  const close = present.filter((v) => v.toLowerCase().includes(given.toLowerCase()));
  if (close.length === 1) return close[0];
  throw new Error(
    close.length > 1
      ? `--compare: "${given}" could be any of ${close.join(", ")}; name one in full`
      : `--compare: no cell in these results has the ${axis} "${given}". ${present.length ? `They have: ${present.join(", ")}` : "There are no cells"}`,
  );
}

/**
 * Compares two values of one axis while holding the task and the other two axes
 * fixed. Trials are averaged within each side of a pair first, so a pair counts
 * once regardless of how many trials it has; pairs missing either side are dropped.
 */
export function compareAxis(
  results: CellResult[],
  axis: ComparisonAxis,
  baseline: string,
  treatment: string,
): AxisComparison {
  const contextOf = (c: CellAxes): string => {
    const parts: string[] = [];
    if (axis !== "harness") parts.push(c.harness);
    if (axis !== "model") parts.push(c.model);
    if (axis !== "skills") parts.push(c.skills);
    return parts.join(" / ");
  };

  const relevant = scoredCells(results).filter(
    (r) => r.cell[axis] === baseline || r.cell[axis] === treatment,
  );
  const paired: Array<{
    taskId: string;
    context: string;
    base: PairSide;
    treat: PairSide;
  }> = [];
  for (const group of groupBy(
    relevant,
    (r) => `${r.cell.taskId}\u0000${contextOf(r.cell)}`,
  ).values()) {
    const base = group.filter((r) => r.cell[axis] === baseline);
    const treat = group.filter((r) => r.cell[axis] === treatment);
    if (base.length === 0 || treat.length === 0) continue;
    paired.push({
      taskId: group[0].cell.taskId,
      context: contextOf(group[0].cell),
      base: summarizeSide(base),
      treat: summarizeSide(treat),
    });
  }
  paired.sort(
    (a, b) =>
      a.taskId.localeCompare(b.taskId) || a.context.localeCompare(b.context),
  );

  const scoreDeltas = paired.map((p) => p.treat.score - p.base.score);
  const label = (p: { taskId: string; context: string }) =>
    p.context ? `${p.taskId} (${p.context})` : p.taskId;

  return {
    axis,
    baseline,
    treatment,
    pairs: paired.length,
    passRateDelta: mean(paired.map((p) => p.treat.passRate - p.base.passRate)),
    scoreDelta: mean(scoreDeltas),
    scoreDeltaInterval: bootstrapMeanInterval(scoreDeltas),
    pValue: signTestPValue(scoreDeltas),
    gained: paired
      .filter((p) => p.base.passRate === 0 && p.treat.passRate > 0)
      .map(label),
    lost: paired
      .filter((p) => p.base.passRate > 0 && p.treat.passRate === 0)
      .map(label),
    wallMsDelta: meanDelta(paired, (s) => s.wallMs),
    tokensDelta: meanDelta(paired, (s) => s.tokens),
    agentCostDelta: meanDelta(paired, (s) => s.costUsd),
    costRatioDelta: meanDelta(paired, (s) => s.costRatio),
    budgetPassRateDelta: meanDelta(paired, (s) => s.budgetPassRate),
    perPair: paired.map((p) => ({
      taskId: p.taskId,
      context: p.context,
      baselinePassRate: p.base.passRate,
      treatmentPassRate: p.treat.passRate,
      baselineScore: p.base.score,
      treatmentScore: p.treat.score,
      scoreDelta: p.treat.score - p.base.score,
    })),
  };
}

const pct = (v: number) => `${(v * 100).toFixed(0)}%`;
const num = (v: number | null, digits = 1) =>
  v === null ? "—" : v.toFixed(digits);
const usd = (v: number | null) => (v === null ? "—" : `$${v.toFixed(2)}`);
const signed = (v: number | null, digits = 1) =>
  v === null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(digits)}`;
const minutes = (ms: number | null) =>
  ms === null ? "—" : `${(ms / 60000).toFixed(1)}m`;

/**
 * What each session said when it handed its work back, cell by cell, with
 * how the cell was graded beside it. Empty when no cell has a summary. The
 * text is the session's and is quoted, not interpreted: a session that says
 * it tested something may not have.
 */
export function renderSessionSummaries(results: CellResult[]): string {
  const told = results.filter((r) => r.agent?.summary);
  if (told.length === 0) return "";
  const lines = [
    "### What each session said",
    "",
    "Each session's closing message, as written. Nothing here is graded or checked.",
  ];
  for (const r of [...told].sort((a, b) => a.cell.id.localeCompare(b.cell.id))) {
    const failed = r.result.checks.filter((c) => !c.passed && !c.advisory).map((c) => `\`${c.id}\``);
    const verdict = failed.length ? `${r.result.status}, failing ${failed.join(", ")}` : r.result.status;
    lines.push(
      "",
      `#### ${r.cell.taskId} · ${r.cell.model} · ${r.cell.skills} · trial ${r.cell.trial}`,
      "",
      `Graded: ${verdict}.`,
      "",
      ...r.agent!.summary!.split("\n").map((l) => (l.trim() ? `> ${l}` : ">")),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Markdown report: variant leaderboard plus one section per requested comparison. */
/** Text that can sit in a table cell. */
const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

export function renderExperimentReport(
  results: CellResult[],
  comparisons: AxisComparison[] = [],
): string {
  const lines: string[] = [];
  lines.push(
    `| Harness | Model | Skills | Cells | Pass rate (95% CI) | Pass within ${COST_BUDGET_RATIO}× bill | Bill vs reference | pass@1 | pass@k | Score (95% CI) | Wall | Turns | Agent $/cell | Agent $/pass | App $/1M |`,
    "|---|---|---|---:|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|",
  );
  for (const v of summarizeVariants(results)) {
    lines.push(
      `| ${v.harness} | ${v.model} | ${v.skills} | ${v.cells} | ${pct(v.passRate)} (${pct(v.passRateInterval.low)}–${pct(v.passRateInterval.high)}) | ${v.budgetPassRate === null ? "—" : `${pct(v.budgetPassRate)} (${v.passesWithinBudget}/${v.costedCells})`} | ${v.medianCostRatio === null ? "—" : `${v.medianCostRatio.toFixed(2)}×`} | ${pct(v.passAt1)} | ${pct(v.passAtK)} (k=${v.k}) | ${num(v.meanScore)} (${num(v.meanScoreInterval.low)}–${num(v.meanScoreInterval.high)}) | ${minutes(v.medianWallMs)} | ${num(v.meanTurns, 0)} | ${usd(v.meanAgentCostUsd)} | ${usd(v.agentCostPerPassUsd)} | ${usd(v.meanAppCostPer1M)} |`,
    );
  }

  for (const c of comparisons) {
    lines.push(
      "",
      `### ${c.axis}: ${c.treatment} vs ${c.baseline}`,
      "",
      c.pairs === 0
        ? "No task was run under both values, so there is nothing to pair."
        : `Across ${c.pairs} paired task/variant combinations: pass rate ${signed(c.passRateDelta * 100, 0)} pts, score ${signed(c.scoreDelta)} (95% CI ${signed(c.scoreDeltaInterval.low)} to ${signed(c.scoreDeltaInterval.high)}, sign test p=${c.pValue.toFixed(3)}), wall ${signed(c.wallMsDelta === null ? null : c.wallMsDelta / 60000)}m, tokens ${signed(c.tokensDelta, 0)}, agent cost ${signed(c.agentCostDelta, 2)} USD, app bill ${signed(c.costRatioDelta, 2)}× reference, passes within budget ${signed(c.budgetPassRateDelta === null ? null : c.budgetPassRateDelta * 100, 0)} pts.`,
    );
    if (c.gained.length) lines.push("", `Newly passing: ${c.gained.join(", ")}`);
    if (c.lost.length) lines.push("", `No longer passing: ${c.lost.join(", ")}`);
    if (c.perPair.length) {
      lines.push(
        "",
        `| Task | Held fixed | ${c.baseline} pass | ${c.treatment} pass | ${c.baseline} score | ${c.treatment} score | Δ score |`,
        "|---|---|---:|---:|---:|---:|---:|",
      );
      for (const p of c.perPair) {
        lines.push(
          `| ${p.taskId} | ${p.context || "—"} | ${pct(p.baselinePassRate)} | ${pct(p.treatmentPassRate)} | ${num(p.baselineScore)} | ${num(p.treatmentScore)} | ${signed(p.scoreDelta)} |`,
        );
      }
    }
  }
  const failures = summarizeFailures(results);
  if (failures.length > 0) {
    lines.push(
      "",
      "### What failed",
      "",
      "Every required check that some cell failed. \"Alone\" counts the cells for which it was the only one: without it they would have passed.",
      "",
      "| Task | Check | Failed | Alone | By | For example |",
      "|---|---|---:|---:|---|---|",
    );
    for (const f of failures) {
      lines.push(
        `| ${f.taskId} | \`${f.checkId}\`: ${cell(f.name)} | ${f.failed}/${f.graded} | ${f.onlyFailure} | ${f.failedBy.join("; ")} | ${cell(f.example) || "—"} |`,
      );
    }
  }
  const designs = summarizeDesigns(results);
  if (designs.length > 0) {
    lines.push(
      "",
      "### Designs, as measured",
      "",
      "The products each solution's workload touched, from the runtime's records, not from its source or its config.",
      "",
      "| Task | Design | Cells | Passed | Over budget | Median bill | vs reference | Rows written / op | Chosen by |",
      "|---|---|---:|---:|---:|---:|---:|---:|---|",
    );
    for (const d of designs) {
      const rows = d.rowsWrittenPerOp;
      lines.push(
        `| ${d.taskId} | ${d.label} | ${d.cells} | ${d.passes} | ${d.overBudget === null ? "—" : d.overBudget} | ${d.medianMonthlyUsd === null ? "—" : `$${d.medianMonthlyUsd.toFixed(2)}/mo`} | ${d.medianCostRatio === null ? "—" : `${d.medianCostRatio.toFixed(2)}×`} | ${rows === null ? "—" : rows.min === rows.max ? rows.min : `${rows.min}–${rows.max}`} | ${d.chosenBy.join("; ")} |`,
      );
    }
  }
  const briefs = compareBriefVariants(results);
  if (briefs.length > 0) {
    lines.push(
      "",
      "### What the brief changed",
      "",
      "A task and a variant of it are graded by the same grader against the same reference; only the brief differs. Each row is one harness, model and skill set that ran both.",
      "",
    );
    const bill = (side: BriefSide) => (side.medianMonthlyUsd === null ? "—" : `$${side.medianMonthlyUsd.toFixed(2)}/mo`);
    const over = (side: BriefSide) => (side.budgeted ? `${side.overBudget}/${side.budgeted}` : "—");
    const atPeak = (side: BriefSide) => (side.peakChecked ? `${side.overAtPeak}/${side.peakChecked}` : "—");
    // The peak columns are for tasks that state a peak, and are left out of a report with none.
    const peaks = briefs.some((b) => b.base.peakChecked > 0 || b.variant.peakChecked > 0);
    type Column = [head: string, right: boolean, cell: (b: BriefComparison) => string];
    const columns: Column[] = [
      ["Task", false, (b) => b.baseTaskId],
      ["Variant", false, (b) => b.variantTaskId],
      ["Model", false, (b) => b.model],
      ["Skills", false, (b) => b.skills],
      ["Passed", true, (b) => `${b.base.passes}/${b.base.cells}`],
      ["Passed (variant)", true, (b) => `${b.variant.passes}/${b.variant.cells}`],
      ...(peaks
        ? ([
            ["Over a limit at the peak", true, (b) => atPeak(b.base)],
            ["Over a limit at the peak (variant)", true, (b) => atPeak(b.variant)],
          ] satisfies Column[])
        : []),
      ["Over budget", true, (b) => over(b.base)],
      ["Over budget (variant)", true, (b) => over(b.variant)],
      ["Median bill", true, (b) => bill(b.base)],
      ["Median bill (variant)", true, (b) => bill(b.variant)],
      ["Variant / task", true, (b) => (b.billRatio === null ? "—" : `${b.billRatio.toFixed(2)}×`)],
    ];
    lines.push(
      `| ${columns.map(([head]) => head).join(" | ")} |`,
      `|${columns.map(([, right]) => (right ? "---:" : "---")).join("|")}|`,
    );
    for (const b of briefs) lines.push(`| ${columns.map(([, , cell]) => cell(b)).join(" | ")} |`);
    const apart = briefs.filter((b) => b.baseMatrices.join() !== b.variantMatrices.join());
    if (apart.length > 0) {
      const pairs = [
        ...new Set(
          apart.map(
            (b) => `${b.baseTaskId} in ${b.baseMatrices.join(", ")} and ${b.variantTaskId} in ${b.variantMatrices.join(", ")}`,
          ),
        ),
      ];
      lines.push(
        "",
        `Not run together: ${pairs.join("; ")}. The cells of the two briefs were not interleaved, so a difference between them may be a difference between the runs.`,
      );
    }
    lines.push("");
    for (const b of briefs) {
      if (!b.base.designs.length && !b.variant.designs.length) continue;
      lines.push(
        `- ${b.model} / ${b.skills}: ${b.baseTaskId} built ${b.base.designs.join("; ") || "nothing measured"}. ${b.variantTaskId} built ${b.variant.designs.join("; ") || "nothing measured"}.`,
      );
    }
  }
  // What the meter said it could not vouch for. A pass beside one of these is a pass with that left open.
  const warned = scoredCells(results).filter((r) => (r.result.usage?.warnings ?? []).length > 0);
  if (warned.length > 0) {
    lines.push(
      "",
      "### What the measurements leave open",
      "",
      `${warned.length} of ${scoredCells(results).length} cells were measured with a warning. Each is counted above as graded; the warning says what its figures or its passes do not cover.`,
      "",
    );
    for (const r of [...warned].sort((a, b) => a.cell.id.localeCompare(b.cell.id))) {
      for (const w of r.result.usage!.warnings) lines.push(`- \`${r.cell.id}\` (${r.result.status}): ${w.replace(/\s+/g, " ").trim()}`);
    }
  }
  lines.push(...renderRegradings(results));
  // What each confined session asked the network for. A refusal is not a fault of the session: it is what it reached for.
  const confined = results.filter((r) => r.egress?.policy.mode === "allowlist");
  if (confined.length > 0) {
    const open = results.filter((r) => r.agent && !r.egress).length;
    lines.push(
      "",
      "### What sessions asked the network for",
      "",
      `${confined.length} of ${results.length} cells ran with the session's network confined to an allowlist and the harness's own web tools turned off.${
        open > 0 ? ` ${open} ran with the network open, and what those reached is not known; the two kinds are not the same condition.` : ""
      }`,
      "",
    );
    for (const r of [...confined].sort((a, b) => a.cell.id.localeCompare(b.cell.id))) {
      lines.push(`- \`${r.cell.id}\`: ${describeEgress(r.egress!)}`);
    }
  }
  const invalid = results.filter((r) => r.valid === false);
  if (invalid.length > 0) {
    lines.push(
      "",
      `### Excluded cells`,
      "",
      `${invalid.length} cell(s) did not run under their assigned conditions and are not counted above:`,
      "",
    );
    for (const r of invalid) {
      lines.push(`- \`${r.cell.id}\`: ${(r.invalidReasons ?? ["no reason recorded"]).join("; ")}`);
    }
  }
  return lines.join("\n") + "\n";
}
