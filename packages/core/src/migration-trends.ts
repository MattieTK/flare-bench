import { FRAMEWORK_SPECS } from "./frameworks.ts";
import type {
  FrameworkDiffChange,
  FrameworkMigrationDelta,
  FrameworkMigrationSpec,
  MigrationFrameworkResult,
  MigrationHistoryResponse,
  MigrationResultLite,
  MigrationRunDiff,
  MigrationRunSummary,
  MigrationStageName,
  MigrationTrendPoint,
} from "./types.ts";

export const ORDERED_MIGRATION_STAGES: readonly MigrationStageName[] = [
  "generate",
  "migrate",
  "audit",
  "build",
  "deploy_dry_run",
  "workers_check",
  "smoke_test",
] as const;

type RunWithLiteResults = Omit<MigrationRunSummary, "results"> & {
  results?: readonly MigrationResultLite[];
};

const DEFAULT_FALLBACK_POPULARITY_WEIGHT = 50;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function statusRank(status: MigrationFrameworkResult["status"]): number {
  if (status === "pass") return 2;
  if (status === "partial") return 1;
  return 0;
}

/**
 * Computes how many of the 7 ordered migration pipeline stages passed.
 * Uses recorded stage rows when available (treating skipped `workers_check`
 * after a passing `build` and `deploy_dry_run` on static assets builds as passed),
 * otherwise infers stage depth cleanly from `(status, failedStage)`.
 */
export function inferPassedStageCount(
  result: Pick<MigrationResultLite, "status" | "failedStage" | "stages">,
): number {
  if (result.stages && result.stages.length > 0) {
    let passed = result.stages.filter((s) => s.status === "pass").length;
    const workersCheck = result.stages.find((s) => s.stage === "workers_check");
    const buildPassed = result.stages.some(
      (s) => s.stage === "build" && s.status === "pass",
    );
    const dryRunPassed = result.stages.some(
      (s) => s.stage === "deploy_dry_run" && s.status === "pass",
    );
    if (workersCheck?.status === "skip" && buildPassed && dryRunPassed) {
      passed += 1;
    }
    return Math.max(0, Math.min(ORDERED_MIGRATION_STAGES.length, passed));
  }

  if (result.status === "pass") {
    return ORDERED_MIGRATION_STAGES.length;
  }
  if (result.failedStage) {
    const idx = ORDERED_MIGRATION_STAGES.indexOf(result.failedStage);
    if (idx >= 0) return idx;
  }
  if (result.status === "partial") {
    return ORDERED_MIGRATION_STAGES.length - 1;
  }
  return 0;
}

/**
 * Computes a catalog-normalized 0-100 score weighted by each framework's npm
 * popularity score (fallback 50 for unranked/non-npm entries) so historic runs
 * remain directly comparable as the framework catalog expands.
 */
export function computeMigrationRunScore(
  results: readonly MigrationResultLite[],
  catalogSpecs: readonly FrameworkMigrationSpec[] = FRAMEWORK_SPECS,
): { weightedScore: number; stageDepthScore: number } {
  if (catalogSpecs.length === 0) {
    return { weightedScore: 0, stageDepthScore: 0 };
  }

  const byId = new Map<string, MigrationResultLite>();
  for (const r of results) {
    byId.set(r.frameworkId, r);
  }

  let totalWeight = 0;
  let earnedWeight = 0;
  let stageEarnedWeight = 0;
  const totalStages = ORDERED_MIGRATION_STAGES.length;

  for (const spec of catalogSpecs) {
    const weight =
      spec.popularity?.popularityScore ??
      spec.audienceScore ??
      DEFAULT_FALLBACK_POPULARITY_WEIGHT;
    totalWeight += weight;

    const res = byId.get(spec.id);
    if (!res) continue;

    const credit = res.status === "pass" ? 1 : res.status === "partial" ? 0.5 : 0;
    const stageCredit = inferPassedStageCount(res) / totalStages;

    earnedWeight += weight * credit;
    stageEarnedWeight += weight * stageCredit;
  }

  if (totalWeight <= 0) {
    return { weightedScore: 0, stageDepthScore: 0 };
  }

  return {
    weightedScore: round1((earnedWeight / totalWeight) * 100),
    stageDepthScore: round1((stageEarnedWeight / totalWeight) * 100),
  };
}

/**
 * Diffs two migration runs framework-by-framework, classifying improvements,
 * regressions, stage-depth shifts, and upstream generator version changes.
 */
export function diffMigrationRuns(
  baseRun: RunWithLiteResults,
  headRun: RunWithLiteResults,
  catalogSpecs: readonly FrameworkMigrationSpec[] = FRAMEWORK_SPECS,
): MigrationRunDiff {
  const baseResults = baseRun.results ?? [];
  const headResults = headRun.results ?? [];

  const baseById = new Map<string, MigrationResultLite>();
  for (const r of baseResults) baseById.set(r.frameworkId, r);

  const headById = new Map<string, MigrationResultLite>();
  for (const r of headResults) headById.set(r.frameworkId, r);

  const specById = new Map<string, FrameworkMigrationSpec>();
  const orderById = new Map<string, number>();
  catalogSpecs.forEach((spec, idx) => {
    specById.set(spec.id, spec);
    orderById.set(spec.id, idx);
  });

  const allIds = [...new Set([...baseById.keys(), ...headById.keys()])].sort(
    (a, b) => {
      const oa = orderById.get(a) ?? Number.MAX_SAFE_INTEGER;
      const ob = orderById.get(b) ?? Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return a.localeCompare(b);
    },
  );

  const baseScore = computeMigrationRunScore(baseResults, catalogSpecs);
  const headScore = computeMigrationRunScore(headResults, catalogSpecs);

  let improvedCount = 0;
  let regressedCount = 0;
  let stageImprovedCount = 0;
  let stageRegressedCount = 0;
  let generatorChangedCount = 0;
  let unchangedCount = 0;

  const deltas: FrameworkMigrationDelta[] = [];

  for (const id of allIds) {
    const base = baseById.get(id);
    const head = headById.get(id);
    const spec = specById.get(id);

    const basePassedStages = base ? inferPassedStageCount(base) : 0;
    const headPassedStages = head ? inferPassedStageCount(head) : 0;

    let change: FrameworkDiffChange = "unchanged";
    if (!base && head) {
      change = "added";
    } else if (base && !head) {
      change = "removed";
    } else if (base && head) {
      const bs = statusRank(base.status);
      const hs = statusRank(head.status);
      if (hs > bs) {
        change = "improved";
        improvedCount++;
      } else if (hs < bs) {
        change = "regressed";
        regressedCount++;
      } else if (headPassedStages > basePassedStages) {
        change = "stage_improved";
        stageImprovedCount++;
      } else if (headPassedStages < basePassedStages) {
        change = "stage_regressed";
        stageRegressedCount++;
      } else {
        change = "unchanged";
        unchangedCount++;
      }
    }

    const baseGen = base?.generatorVersion ?? null;
    const headGen = head?.generatorVersion ?? null;
    const generatorVersionChanged = Boolean(baseGen && headGen && baseGen !== headGen);
    if (generatorVersionChanged) {
      generatorChangedCount++;
    }

    const bundleGzipDeltaBytes =
      base && head && base.bundleGzipBytes > 0 && head.bundleGzipBytes > 0
        ? head.bundleGzipBytes - base.bundleGzipBytes
        : null;

    const smokeTtfbDeltaMs =
      base && head && base.smokeTtfbMs > 0 && head.smokeTtfbMs > 0
        ? round1(head.smokeTtfbMs - base.smokeTtfbMs)
        : null;

    deltas.push({
      frameworkId: id,
      frameworkName:
        spec?.name ?? head?.frameworkName ?? base?.frameworkName ?? id,
      popularityScore:
        spec?.popularity?.popularityScore ?? spec?.audienceScore ?? null,
      npmRank: spec?.popularity?.npmRank ?? null,
      change,
      baseStatus: base?.status ?? null,
      headStatus: head?.status ?? null,
      baseFailedStage: base?.failedStage ?? null,
      headFailedStage: head?.failedStage ?? null,
      baseFailureClass: base?.failureClass ?? null,
      headFailureClass: head?.failureClass ?? null,
      baseGeneratorVersion: baseGen,
      headGeneratorVersion: headGen,
      generatorVersionChanged,
      basePassedStages,
      headPassedStages,
      bundleGzipDeltaBytes,
      smokeTtfbDeltaMs,
    });
  }

  return {
    baseRun: {
      id: baseRun.id,
      cfVersion: baseRun.cfVersion,
      startedAt: baseRun.startedAt,
      triggeredBy: baseRun.triggeredBy,
      passed: baseRun.passed,
      partial: baseRun.partial,
      failed: baseRun.failed,
      totalFrameworks: baseRun.totalFrameworks,
      score: baseScore.weightedScore,
    },
    headRun: {
      id: headRun.id,
      cfVersion: headRun.cfVersion,
      startedAt: headRun.startedAt,
      triggeredBy: headRun.triggeredBy,
      passed: headRun.passed,
      partial: headRun.partial,
      failed: headRun.failed,
      totalFrameworks: headRun.totalFrameworks,
      score: headScore.weightedScore,
    },
    cfVersionChanged: baseRun.cfVersion !== headRun.cfVersion,
    scoreDelta: round1(headScore.weightedScore - baseScore.weightedScore),
    functionalDelta: headRun.passed - baseRun.passed,
    improvedCount,
    regressedCount,
    stageImprovedCount,
    stageRegressedCount,
    generatorChangedCount,
    unchangedCount,
    deltas,
  };
}

/**
 * Selects the default comparison baseline run for `headRun`:
 * prefers the most recent earlier full-matrix completed run with a different
 * `cfVersion`, falling back to the immediately preceding full-matrix run.
 */
export function selectComparisonBaseRun<
  T extends Omit<MigrationRunSummary, "results">,
>(
  runsDescendingOrUnsorted: readonly T[],
  headRun: Omit<MigrationRunSummary, "results">,
  catalogSize: number,
): T | null {
  const fullThreshold = Math.min(10, Math.ceil(Math.max(1, catalogSize) * 0.5));
  const completedFull = runsDescendingOrUnsorted
    .filter(
      (r) =>
        r.status === "completed" &&
        r.id !== headRun.id &&
        r.totalFrameworks >= fullThreshold &&
        Date.parse(r.startedAt) <= Date.parse(headRun.startedAt),
    )
    .sort((a, b) => {
      const timeCmp = Date.parse(b.startedAt) - Date.parse(a.startedAt);
      if (timeCmp !== 0 && Number.isFinite(timeCmp)) return timeCmp;
      return b.id.localeCompare(a.id);
    });

  if (completedFull.length === 0) return null;
  const distinctCf = completedFull.find((r) => r.cfVersion !== headRun.cfVersion);
  return distinctCf ?? completedFull[0];
}

/**
 * Builds chronological migration trend series (popularity-weighted score and total
 * functional generators) plus the latest release/sweep diff across completed runs.
 */
export function buildMigrationTrendSeries(
  runs: readonly RunWithLiteResults[],
  catalogSpecs: readonly FrameworkMigrationSpec[] = FRAMEWORK_SPECS,
): MigrationHistoryResponse {
  const catalogSize = catalogSpecs.length;
  const fullThreshold = Math.min(10, Math.ceil(Math.max(1, catalogSize) * 0.5));

  const sortedCompleted = runs
    .filter((r) => r.status === "completed")
    .slice()
    .sort((a, b) => {
      const timeCmp = Date.parse(a.startedAt) - Date.parse(b.startedAt);
      if (timeCmp !== 0 && Number.isFinite(timeCmp)) return timeCmp;
      return a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id);
    });

  const points: MigrationTrendPoint[] = [];
  const fullRuns: RunWithLiteResults[] = [];
  let prevFullRun: RunWithLiteResults | null = null;

  for (const run of sortedCompleted) {
    const isFullMatrix = run.totalFrameworks >= fullThreshold;
    const score = computeMigrationRunScore(run.results ?? [], catalogSpecs);
    const passRatePct = round1(
      (run.passed / Math.max(1, run.totalFrameworks)) * 100,
    );

    let scoreDeltaFromPrev: number | null = null;
    let functionalDeltaFromPrev: number | null = null;
    let improvedIds: string[] = [];
    let regressedIds: string[] = [];

    if (isFullMatrix) {
      if (prevFullRun) {
        const diff = diffMigrationRuns(prevFullRun, run, catalogSpecs);
        scoreDeltaFromPrev = diff.scoreDelta;
        functionalDeltaFromPrev = diff.functionalDelta;
        improvedIds = diff.deltas
          .filter((d) => d.change === "improved")
          .map((d) => d.frameworkId);
        regressedIds = diff.deltas
          .filter((d) => d.change === "regressed")
          .map((d) => d.frameworkId);
      }
      prevFullRun = run;
      fullRuns.push(run);
    }

    points.push({
      runId: run.id,
      cfVersion: run.cfVersion,
      triggeredBy: run.triggeredBy,
      status: run.status,
      startedAt: run.startedAt,
      ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
      totalFrameworks: run.totalFrameworks,
      catalogSize,
      isFullMatrix,
      functionalCount: run.passed,
      partialCount: run.partial,
      failedCount: run.failed,
      passRatePct,
      weightedScore: score.weightedScore,
      stageDepthScore: score.stageDepthScore,
      scoreDeltaFromPrev,
      functionalDeltaFromPrev,
      improvedIds,
      regressedIds,
    });
  }

  let latestDiff: MigrationRunDiff | null = null;
  if (fullRuns.length >= 2) {
    const head = fullRuns[fullRuns.length - 1];
    const earlier = fullRuns.slice(0, -1);
    const distinctCf = [...earlier]
      .reverse()
      .find((r) => r.cfVersion !== head.cfVersion);
    const base = distinctCf ?? earlier[earlier.length - 1];
    latestDiff = diffMigrationRuns(base, head, catalogSpecs);
  }

  return {
    catalogSize,
    points,
    latestDiff,
  };
}
