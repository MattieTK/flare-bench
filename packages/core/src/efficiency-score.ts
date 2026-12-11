import { RATE_CARD_RETRIEVED_AT } from "./rate-card.ts";
import { median } from "./stats.ts";
import {
  projectEfficiency,
  scoreCostRatio,
  type EfficiencyReport,
  type PhaseMeasurement,
  type ScaleProfile,
  type StoredBytes,
} from "./usage.ts";

/**
 * What a task's reference solution costs at the task's scale profile, measured
 * by the same meter under the same workload as a candidate. A candidate is
 * scored on the ratio of its projected bill to this number, so the score does
 * not depend on an absolute dollar target somebody guessed.
 */
export interface ReferenceBaseline {
  taskId: string;
  /** Marginal monthly cost (no allowances) of the reference at scale: the median of `runs`. */
  monthlyUsd: number;
  phases: Array<{ phaseId: string; usdPerMillionOps: number }>;
  /** Reference runs the median was taken over, and (max - min) / median across them. */
  runs: number;
  spread: number;
  /** Hash of the reference source, the grader and the scale profile it was measured with. */
  fingerprint: string;
  rateCardRetrievedAt: string;
  measuredAt: string;
}

export interface EfficiencyResult {
  report: EfficiencyReport;
  /** The candidate's marginal monthly cost at scale. */
  monthlyUsd: number;
  reference?: { monthlyUsd: number; measuredAt: string };
  /** Candidate cost / reference cost. Below 1 is cheaper than the reference. */
  costRatio?: number;
  /** 0..100 from `scoreCostRatio`; absent when there is nothing sound to compare. */
  costScore?: number;
  /** Why the result is unscored or should be read with care. */
  notes: string[];
}

/**
 * Projects a candidate's measured usage to the task's scale and, when a
 * reference baseline exists, scores the candidate against it.
 *
 * No cost score is produced when a phase of the profile was not measured: a
 * bill missing a phase is cheaper for the wrong reason.
 */
export function evaluateEfficiency(
  profile: ScaleProfile,
  measurements: PhaseMeasurement[],
  baseline?: ReferenceBaseline,
  stored?: StoredBytes,
): EfficiencyResult {
  const report = projectEfficiency(profile, measurements, stored);
  const monthlyUsd = report.marginalBill.totalUsd;
  const notes: string[] = [];
  const result: EfficiencyResult = { report, monthlyUsd, notes };

  if (report.unmeasuredPhases.length > 0) {
    notes.push(
      `Not scored: phase(s) ${report.unmeasuredPhases.join(", ")} were not measured, so the bill is incomplete.`,
    );
    return result;
  }
  if (!baseline) {
    notes.push("Not scored: no reference baseline for this task (run `eval rebaseline`).");
    return result;
  }
  if (!(baseline.monthlyUsd > 0)) {
    notes.push("Not scored: the reference baseline is zero.");
    return result;
  }
  if (baseline.rateCardRetrievedAt !== RATE_CARD_RETRIEVED_AT) {
    notes.push(
      `The baseline was priced with the ${baseline.rateCardRetrievedAt} rate card; the current card is ${RATE_CARD_RETRIEVED_AT}. Re-run \`eval rebaseline\`.`,
    );
  }

  result.reference = { monthlyUsd: baseline.monthlyUsd, measuredAt: baseline.measuredAt };
  result.costRatio = Math.round((monthlyUsd / baseline.monthlyUsd) * 1000) / 1000;
  result.costScore = scoreCostRatio(monthlyUsd, baseline.monthlyUsd);
  return result;
}

/** Folds several reference measurements of one task into a baseline. */
export function buildBaseline(
  taskId: string,
  reports: EfficiencyReport[],
  fingerprint: string,
  measuredAt: string,
): ReferenceBaseline {
  if (reports.length === 0) throw new Error(`No reference measurements for ${taskId}`);
  const totals = reports.map((r) => r.marginalBill.totalUsd);
  const mid = median(totals);
  const phaseIds = reports[0].phases.map((p) => p.phaseId);
  const round = (v: number) => Math.round(v * 10_000) / 10_000;
  return {
    taskId,
    monthlyUsd: round(mid),
    phases: phaseIds.map((phaseId) => ({
      phaseId,
      usdPerMillionOps: round(
        median(
          reports.map(
            (r) => r.phases.find((p) => p.phaseId === phaseId)?.usdPerMillionOps ?? 0,
          ),
        ),
      ),
    })),
    runs: reports.length,
    spread: mid > 0 ? round((Math.max(...totals) - Math.min(...totals)) / mid) : 0,
    fingerprint,
    rateCardRetrievedAt: RATE_CARD_RETRIEVED_AT,
    measuredAt,
  };
}

const usd = (v: number) =>
  v >= 1000 ? `$${Math.round(v).toLocaleString("en-US")}` : `$${v.toFixed(2)}`;

/** A plain-text account of one task's projected bill, for terminals and reports. */
export function renderEfficiencyResult(taskId: string, result?: EfficiencyResult): string {
  if (!result) {
    return `${taskId}: no projected bill (the run was not metered or the task has no scale profile)`;
  }
  const { report } = result;
  const lines: string[] = [];
  const versus =
    result.costRatio !== undefined && result.reference
      ? `  ${result.costRatio}x the reference (${usd(result.reference.monthlyUsd)})  cost score ${result.costScore}`
      : "";
  lines.push(`${taskId}: ${usd(result.monthlyUsd)}/month${versus}`);
  lines.push(`  at: ${report.profile}`);
  for (const p of report.phases) {
    lines.push(
      `  phase ${p.phaseId.padEnd(14)} ${usd(p.monthlyUsd).padStart(10)}/mo  $${p.usdPerMillionOps}/M ops  (${p.ops} measured)`,
    );
  }
  for (const line of report.marginalBill.lines.slice(0, 6)) {
    if (line.usd <= 0) continue;
    lines.push(`  ${`${line.product}: ${line.label}`.padEnd(44)} ${usd(line.usd).padStart(10)}`);
  }
  for (const f of report.findings) {
    lines.push(
      `  [${f.severity}] ${f.title}${f.monthlyUsd !== undefined ? ` (${usd(f.monthlyUsd)}/mo)` : ""}`,
    );
    lines.push(`      ${f.evidence}`);
  }
  for (const note of result.notes) lines.push(`  note: ${note}`);
  return lines.join("\n");
}
