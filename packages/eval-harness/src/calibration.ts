import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRequiredCheck, type EvalTaskResult, type LiveRunEvent } from "@flare-bench/core";
import { evaluateTask } from "./runner.ts";
import { getTaskModule, TASK_MODULES } from "./tasks/registry.ts";
import type { CalibrationSolution, TaskGraderModule } from "./types.ts";

/**
 * Calibration: grading solutions whose verdict is known.
 *
 * A reference that passes shows a grader can say yes. It does not show the
 * grader can say no, or that it says yes to a sound design that is not the
 * reference's. A task's calibration solutions are the evidence for both: each
 * is a complete solution with the verdict it must get, down to which checks
 * fail. A grader change that lets a wasteful design through, or starts
 * failing a sound one, shows up here before it shows up in a model's score.
 */
export interface CalibrationOutcome {
  taskId: string;
  solutionId: string;
  design: string;
  expected: CalibrationSolution["expect"];
  status: EvalTaskResult["status"];
  /** Checks outside architecture that did not pass. */
  failing: string[];
  /** What each failing check said, so a disagreement can be read without grading again. */
  failingDetails: Record<string, string>;
  score: number;
  monthlyUsd?: number;
  /** The solution's bill over the reference's. */
  costRatio?: number;
  /** Efficiency findings the result carried, by id. */
  findings: string[];
  /** Ways the result differs from what was expected; empty when the grader agrees. */
  problems: string[];
}

/** How a result differs from a calibration solution's expected verdict. */
export function calibrationProblems(expect: CalibrationSolution["expect"], result: EvalTaskResult): string[] {
  const problems: string[] = [];
  if (result.status !== expect.status) {
    problems.push(
      `status is ${result.status}, expected ${expect.status}${result.errorMessage ? ` (${result.errorMessage})` : ""}`,
    );
  }
  const failing = failingChecks(result);
  const expected = new Set(expect.failing ?? []);
  const allowed = new Set(expect.mayFail ?? []);
  const unexpected = failing.filter((id) => !expected.has(id) && !allowed.has(id));
  const missed = [...expected].filter((id) => !failing.includes(id));
  if (unexpected.length) problems.push(`failed, but should pass: ${unexpected.join(", ")}`);
  if (missed.length) problems.push(`passed, but should fail: ${missed.join(", ")}`);

  if (expect.costRatio) {
    const ratio = result.efficiency?.costRatio;
    const { min, max } = expect.costRatio;
    if (ratio === undefined) problems.push(`no bill to compare with the reference's, expected ${min} to ${max} times it`);
    else if (ratio < min || ratio > max) problems.push(`bill is ${ratio} times the reference's, expected ${min} to ${max}`);
  }
  if (expect.findings?.length) {
    const found = new Set((result.efficiency?.report.findings ?? []).map((f) => f.id));
    const absent = expect.findings.filter((id) => !found.has(id));
    if (absent.length) problems.push(`finding not reported: ${absent.join(", ")}`);
  }
  if (expect.advisoryFailing?.length) {
    const failed = new Set(result.checks.filter((c) => c.advisory && !c.passed).map((c) => c.id));
    const passed = expect.advisoryFailing.filter((id) => !failed.has(id));
    if (passed.length) problems.push(`advisory check did not fail: ${passed.join(", ")}`);
  }
  if (expect.warnings?.length) {
    const said = result.usage?.warnings ?? [];
    const unsaid = expect.warnings.filter((text) => !said.some((w) => w.includes(text)));
    if (unsaid.length) problems.push(`no warning containing: ${unsaid.map((t) => `"${t}"`).join(", ")}`);
  }
  return problems;
}

function failingChecks(result: EvalTaskResult): string[] {
  return result.checks.filter((c) => !c.passed && isRequiredCheck(c)).map((c) => c.id);
}

const DETAIL_LIMIT = 600;

function failingCheckDetails(result: EvalTaskResult): Record<string, string> {
  const details: Record<string, string> = {};
  for (const check of result.checks) {
    if (check.passed || !isRequiredCheck(check)) continue;
    const detail = check.detail ?? "";
    details[check.id] = detail.length > DETAIL_LIMIT ? `${detail.slice(0, DETAIL_LIMIT)}…` : detail;
  }
  return details;
}

/**
 * Builds a solution's project: the reference with the solution's layers laid
 * over it. For a build kept as it was written (`asBuilt`), the reference's
 * source is taken out first, and what is left of the reference is its project
 * files.
 */
export function assembleCalibrationWorkspace(
  taskModule: TaskGraderModule,
  solution: CalibrationSolution,
  targetDir: string,
): void {
  mkdirSync(targetDir, { recursive: true });
  const skip = (source: string) => !/(^|\/)(node_modules|\.cloudflare|dist)(\/|$)/.test(source);
  cpSync(taskModule.referenceDir, targetDir, { recursive: true, filter: skip });
  if (solution.asBuilt) rmSync(join(targetDir, "src"), { recursive: true, force: true });
  for (const layer of solution.layers) {
    if (!existsSync(layer)) throw new Error(`Calibration layer not found: ${layer}`);
    cpSync(layer, targetDir, { recursive: true, filter: skip });
  }
}

export interface CalibrateOptions {
  /** Only these solutions. */
  only?: string[];
  onEvent?: (ev: LiveRunEvent) => void;
}

/** Grades every calibration solution of a task and compares each verdict with the expected one. */
export async function calibrateTask(taskId: string, options: CalibrateOptions = {}): Promise<CalibrationOutcome[]> {
  const taskModule = getTaskModule(taskId);
  if (!taskModule) throw new Error(`Unknown task: ${taskId}`);
  const outcomes: CalibrationOutcome[] = [];
  for (const solution of taskModule.calibration ?? []) {
    if (options.only?.length && !options.only.includes(solution.id)) continue;
    // The runner keeps telemetry beside the workspace; a directory of its own keeps that together.
    const root = mkdtempSync(join(tmpdir(), `flare-bench-calibrate-${taskId}-${solution.id}-`));
    const workspace = join(root, "workspace");
    try {
      assembleCalibrationWorkspace(taskModule, solution, workspace);
      const result = await evaluateTask(taskId, {
        agent: { provider: "reference", model: `calibration:${solution.id}`, workspaceOverrideDir: workspace },
        onEvent: options.onEvent,
      });
      outcomes.push({
        taskId,
        solutionId: solution.id,
        design: solution.design,
        expected: solution.expect,
        status: result.status,
        failing: failingChecks(result),
        failingDetails: failingCheckDetails(result),
        score: result.score.total,
        monthlyUsd: result.efficiency?.monthlyUsd,
        costRatio: result.efficiency?.costRatio,
        findings: (result.efficiency?.report.findings ?? []).map((f) => f.id),
        problems: calibrationProblems(solution.expect, result),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  return outcomes;
}

/** Tasks that have calibration solutions. */
export function calibratedTaskIds(): string[] {
  return Object.entries(TASK_MODULES)
    .filter(([, m]) => (m.calibration?.length ?? 0) > 0)
    .map(([id]) => id);
}

export function renderCalibration(outcomes: CalibrationOutcome[]): string {
  const lines: string[] = [];
  for (const o of outcomes) {
    const bill = o.monthlyUsd === undefined ? "no bill" : `$${o.monthlyUsd.toFixed(2)}/mo`;
    const ratio = o.costRatio === undefined ? "" : ` (${o.costRatio}x reference)`;
    lines.push(
      `${o.problems.length ? "DISAGREES" : "agrees   "}  ${o.taskId} / ${o.solutionId}: ${o.status}, score ${o.score}, ${bill}${ratio}`,
    );
    lines.push(`           ${o.design}`);
    lines.push(`           failing: ${o.failing.length ? o.failing.join(", ") : "nothing"}`);
    // The detail of a check that was expected to fail is not news; the others are the disagreement.
    const expectedToFail = new Set(o.expected.failing ?? []);
    for (const id of o.failing) {
      if (expectedToFail.has(id) || !o.failingDetails[id]) continue;
      lines.push(`             ${id}: ${o.failingDetails[id].replace(/\s+/g, " ").slice(0, 300)}`);
    }
    if (o.findings.length) lines.push(`           findings: ${o.findings.join(", ")}`);
    for (const p of o.problems) lines.push(`           ! ${p}`);
  }
  return lines.join("\n");
}
