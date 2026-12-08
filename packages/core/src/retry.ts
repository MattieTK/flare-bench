import type { EvalTaskResult, MigrationFrameworkResult } from "./types.ts";

const MIGRATION_STATUS_RANK: Record<MigrationFrameworkResult["status"], number> = {
  fail: 1,
  partial: 2,
  pass: 3,
};

const EVAL_STATUS_RANK: Record<EvalTaskResult["status"], number> = {
  error: 1,
  failed: 2,
  partial: 3,
  passed: 4,
};

/**
 * Combines a previous MigrationFrameworkResult with a subsequent rerun attempt,
 * preserving the stronger result while recording attempt counts and recovery metadata.
 */
export function mergeMigrationAttempt(
  previous: MigrationFrameworkResult | null,
  next: MigrationFrameworkResult,
  attemptNumber: number,
): MigrationFrameworkResult {
  if (!previous) {
    return {
      ...next,
      attempts: attemptNumber,
      retried: attemptNumber > 1,
      flakyRecovered: false,
    };
  }

  const firstAttemptStatus = previous.firstAttemptStatus ?? previous.status;
  const firstAttemptFailureClass =
    previous.firstAttemptFailureClass ?? previous.failureClass;

  const best =
    MIGRATION_STATUS_RANK[next.status] >= MIGRATION_STATUS_RANK[previous.status]
      ? next
      : previous;

  return {
    ...best,
    attempts: attemptNumber,
    retried: true,
    flakyRecovered: best.status === "pass" && firstAttemptStatus !== "pass",
    firstAttemptStatus,
    firstAttemptFailureClass,
    durationMs: previous.durationMs + next.durationMs,
  };
}

/**
 * Combines a previous EvalTaskResult with a subsequent rerun attempt,
 * preferring higher status rank and breaking ties by higher Frontier Score.
 */
export function mergeEvalAttempt(
  previous: EvalTaskResult | null,
  next: EvalTaskResult,
  attemptNumber: number,
): EvalTaskResult {
  if (!previous) {
    return {
      ...next,
      attempts: attemptNumber,
      retried: attemptNumber > 1,
      flakyRecovered: false,
    };
  }

  const firstAttemptStatus = previous.firstAttemptStatus ?? previous.status;
  const nextRank = EVAL_STATUS_RANK[next.status];
  const prevRank = EVAL_STATUS_RANK[previous.status];
  const pickNext =
    nextRank > prevRank ||
    (nextRank === prevRank && next.score.total >= previous.score.total);
  const best = pickNext ? next : previous;

  return {
    ...best,
    attempts: attemptNumber,
    retried: true,
    flakyRecovered: best.status === "passed" && firstAttemptStatus !== "passed",
    firstAttemptStatus,
    evalDurationMs: previous.evalDurationMs + next.evalDurationMs,
  };
}

/**
 * Runs a framework migration attempt and reruns at least `retryFailedCount` times (default 1)
 * whenever the attempt does not fully pass.
 */
export async function runMigrationWithRetries(
  runAttempt: (attempt: number) => Promise<MigrationFrameworkResult>,
  retryFailedCount = 1,
  onRetry?: (
    prev: MigrationFrameworkResult,
    nextAttempt: number,
    maxAttempts: number,
  ) => void,
): Promise<MigrationFrameworkResult> {
  const maxAttempts = 1 + Math.max(0, Math.floor(retryFailedCount));
  let merged = mergeMigrationAttempt(null, await runAttempt(1), 1);

  if (merged.status === "pass") {
    return merged;
  }

  for (let attempt = 2; attempt <= maxAttempts; attempt++) {
    onRetry?.(merged, attempt, maxAttempts);
    const nextRes = await runAttempt(attempt);
    merged = mergeMigrationAttempt(merged, nextRes, attempt);
    if (merged.status === "pass") {
      break;
    }
  }

  return merged;
}

/**
 * Runs a Frontier Eval task attempt and reruns at least `retryFailedCount` times (default 1)
 * whenever the attempt does not fully pass.
 */
export async function runEvalWithRetries(
  runAttempt: (attempt: number) => Promise<EvalTaskResult>,
  retryFailedCount = 1,
  onRetry?: (
    prev: EvalTaskResult,
    nextAttempt: number,
    maxAttempts: number,
  ) => void,
): Promise<EvalTaskResult> {
  const maxAttempts = 1 + Math.max(0, Math.floor(retryFailedCount));
  let merged = mergeEvalAttempt(null, await runAttempt(1), 1);

  if (merged.status === "passed") {
    return merged;
  }

  for (let attempt = 2; attempt <= maxAttempts; attempt++) {
    onRetry?.(merged, attempt, maxAttempts);
    const nextRes = await runAttempt(attempt);
    merged = mergeEvalAttempt(merged, nextRes, attempt);
    if (merged.status === "passed") {
      break;
    }
  }

  return merged;
}
