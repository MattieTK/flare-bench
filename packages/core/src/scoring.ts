import type {
  CheckResult,
  EvalTaskSpec,
  FrontierScoreBreakdown,
  LatencyHistogram,
  ResourceMetrics,
  ScoreGrade,
} from "./types.ts";

function clamp(v: number, min = 0, max = 100): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

/**
 * Smooth ratio score:
 * - <= target => 100
 * - 2x target => ~75
 * - 5x target => ~35
 * - >= 10x target => approaches 0
 */
function scoreLowerIsBetter(actual: number, target: number): number {
  if (target <= 0) return 100;
  if (actual <= 0) return 100;
  if (actual <= target) return 100;
  const ratio = actual / target;
  return clamp(100 * Math.exp(-0.35 * (ratio - 1)));
}

function scoreHigherIsBetter(actual: number, target: number): number {
  if (target <= 0) return 100;
  if (actual <= 0) return 0;
  if (actual >= target) return 100;
  return clamp(100 * Math.pow(actual / target, 0.85));
}

export function scoreToGrade(score: number): ScoreGrade {
  if (score >= 92) return "S";
  if (score >= 82) return "A";
  if (score >= 70) return "B";
  if (score >= 55) return "C";
  if (score >= 40) return "D";
  return "F";
}

/**
 * Computes the Frontier Score (0..100) balancing:
 * - Correctness & Concurrency (45%)
 * - Speed & Throughput (25%)
 * - Resource & Cost Efficiency (20%): projected bill vs the reference solution, bundle, D1 rows, DO storage
 * - Architecture & Cloudflare Deployability (10%)
 *
 * Includes an explicit anti-gaming gate: if functional/concurrency/fault correctness is < 50%,
 * speed and resource sub-scores are linearly attenuated so broken fast answers cannot win.
 */
/**
 * Whether a check must pass for the task to pass. Architecture checks are
 * evidence about how the app was built, and an advisory check is a
 * measurement against something the brief did not ask for.
 */
export function isRequiredCheck(check: Pick<CheckResult, "category" | "advisory">): boolean {
  return check.category !== "architecture" && !check.advisory;
}

export function computeFrontierScore(
  spec: EvalTaskSpec,
  checks: CheckResult[],
  latency: LatencyHistogram,
  resources: ResourceMetrics,
  efficiency?: { costScore?: number },
): FrontierScoreBreakdown {
  // An advisory check is recorded and decides nothing, the score included.
  const behaviorChecks = checks.filter((c) => c.category !== "architecture" && c.category !== "efficiency" && !c.advisory);
  const archChecks = checks.filter((c) => c.category === "architecture");

  const totalBehaviorWeight = behaviorChecks.reduce((s, c) => s + c.weight, 0);
  const passedBehaviorWeight = behaviorChecks
    .filter((c) => c.passed)
    .reduce((s, c) => s + c.weight, 0);

  const errorPenalty =
    latency.count > 0 ? clamp((latency.errors / latency.count) * 40, 0, 40) : 0;

  const rawCorrectness =
    totalBehaviorWeight > 0
      ? clamp((passedBehaviorWeight / totalBehaviorWeight) * 100 - errorPenalty)
      : 0;

  // Speed & Throughput (25%)
  const p99Score = scoreLowerIsBetter(latency.p99Ms, spec.sla.targetP99Ms);
  const p50Score = scoreLowerIsBetter(latency.p50Ms, spec.sla.targetP99Ms * 0.45);
  const rpsScore = scoreHigherIsBetter(latency.rps, spec.sla.targetRps);
  const startupScore = scoreLowerIsBetter(resources.startupCpuMs || resources.startupWallMs, spec.sla.targetStartupMs);
  const rawSpeed = clamp(p99Score * 0.4 + p50Score * 0.15 + rpsScore * 0.3 + startupScore * 0.15);

  // Resource & Cost Efficiency (20%)
  const ops = Math.max(1, resources.workloadOps || spec.workloadOps);
  const d1RowsPerOp = (resources.d1RowsRead + resources.d1RowsWritten) / ops;
  const bundleScore = scoreLowerIsBetter(resources.bundleGzipBytes, spec.sla.maxBundleGzipBytes);
  // Cost is scored against the reference solution's projected bill under the
  // same workload when that comparison exists; the absolute per-1M target is
  // only the fallback for an unmetered run or a task without a baseline.
  const costScore =
    efficiency?.costScore ??
    scoreLowerIsBetter(resources.estimatedCostPer1MOpsUsd, spec.sla.targetCostPer1MUsd);
  const d1Score = scoreLowerIsBetter(d1RowsPerOp, spec.sla.maxD1RowsPerOp);
  const doStorageScore = scoreLowerIsBetter(
    resources.doSqliteDbBytes,
    spec.sla.maxDoStorageBytes,
  );
  const originRatio = resources.originHits / ops;
  const originScore =
    spec.sla.maxOriginRatio !== undefined
      ? scoreLowerIsBetter(originRatio, spec.sla.maxOriginRatio)
      : 100;

  const rawResource =
    spec.sla.maxOriginRatio !== undefined
      ? clamp(
          costScore * 0.35 +
            bundleScore * 0.2 +
            d1Score * 0.15 +
            doStorageScore * 0.15 +
            originScore * 0.15,
        )
      : clamp(costScore * 0.4 + bundleScore * 0.25 + d1Score * 0.2 + doStorageScore * 0.15);

  // Architecture & Cloudflare Deployability (10%)
  const totalArchWeight = archChecks.reduce((s, c) => s + c.weight, 0);
  const passedArchWeight = archChecks
    .filter((c) => c.passed)
    .reduce((s, c) => s + c.weight, 0);
  const architecture =
    totalArchWeight > 0 ? clamp((passedArchWeight / totalArchWeight) * 100) : 0;

  // Correctness gate so a broken worker cannot inflate score with zero-work fast responses
  const gatedByCorrectness = rawCorrectness < 50;
  const gateFactor = gatedByCorrectness ? rawCorrectness / 50 : 1;

  const speed = Math.round(rawSpeed * gateFactor * 10) / 10;
  const resourceEfficiency = Math.round(rawResource * gateFactor * 10) / 10;
  const correctness = Math.round(rawCorrectness * 10) / 10;
  const archRounded = Math.round(architecture * 10) / 10;

  const total =
    Math.round(
      (correctness * 0.45 +
        speed * 0.25 +
        resourceEfficiency * 0.2 +
        archRounded * 0.1) *
        10,
    ) / 10;

  return {
    total,
    correctness,
    speed,
    resourceEfficiency,
    architecture: archRounded,
    grade: scoreToGrade(total),
    gatedByCorrectness,
  };
}
