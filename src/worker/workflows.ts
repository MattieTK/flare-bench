import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import {
  FRAMEWORK_SPECS,
  computeMigrationRunScore,
  diffMigrationRuns,
  getFrameworkSpecById,
  mergeEvalAttempt,
  mergeMigrationAttempt,
  selectComparisonBaseRun,
  type AgentProvider,
  type EvalTaskResult,
  type MigrationFrameworkResult,
  type MigrationRunSummary,
} from "@flare-bench/core";
import {
  createEvalRun,
  createMigrationRun,
  insertEvalTaskResult,
  insertMigrationResult,
  listMigrationRunsSlim,
  updateCfRelease,
  updateEvalRun,
  updateMigrationRun,
} from "./db.ts";
import { notifyMigrationCompletion } from "./alerts.ts";
import type { Env, EvalWorkflowParams, MigrationWorkflowParams } from "./env.ts";

function buildSyntheticEvalError(
  runId: string,
  taskId: string,
  errorMessage: string,
): EvalTaskResult {
  return {
    id: `${runId}:${taskId}`,
    runId,
    taskId,
    status: "error",
    score: {
      total: 0,
      correctness: 0,
      speed: 0,
      resourceEfficiency: 0,
      architecture: 0,
      grade: "F",
      gatedByCorrectness: true,
    },
    latency: {
      count: 0,
      errors: 1,
      p50Ms: 0,
      p90Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      meanMs: 0,
      rps: 0,
    },
    resources: {
      bundleRawBytes: 0,
      bundleGzipBytes: 0,
      assetBytes: 0,
      startupCpuMs: 0,
      startupWallMs: 0,
      cpuMsPerReq: 0,
      d1Queries: 0,
      d1RowsRead: 0,
      d1RowsWritten: 0,
      d1DbBytes: 0,
      doRequests: 0,
      doSqliteRowsRead: 0,
      doSqliteRowsWritten: 0,
      doSqliteDbBytes: 0,
      kvReads: 0,
      kvWrites: 0,
      r2ClassAOps: 0,
      r2ClassBOps: 0,
      r2StoredBytes: 0,
      queueMessages: 0,
      workflowSteps: 0,
      originHits: 0,
      workloadOps: 0,
      estimatedCostPer1MOpsUsd: 0,
    },
    checks: [],
    evalDurationMs: 0,
    errorMessage,
    createdAt: new Date().toISOString(),
  };
}

function buildSyntheticMigrationFailure(
  runId: string,
  frameworkId: string,
  cfVersion: string,
  errMsg: string,
): MigrationFrameworkResult {
  const spec = getFrameworkSpecById(frameworkId);
  return {
    id: `${runId}:${frameworkId}`,
    runId,
    frameworkId,
    frameworkName: spec?.name ?? frameworkId,
    category: spec?.category ?? "frontend",
    migrationMode: spec?.migrationMode ?? "autoconfig",
    generatorVersion: null,
    frameworkVersion: null,
    cfVersion,
    status: "fail",
    failedStage: "generate",
    failureClass: "timeout",
    stages: [
      {
        stage: "generate",
        status: "fail",
        durationMs: 0,
        summary: "Container execution failed prior to stage completion",
        stderrSnippet: errMsg.slice(-1200),
      },
    ],
    transferAudit: {
      passed: false,
      requiredPassed: 0,
      requiredTotal: 1,
      recommendedPassed: 0,
      recommendedTotal: 0,
      hasCloudflareConfig: false,
      hasBuildOutput: false,
      hasExpectedAdapter: false,
      hasModuleType: false,
      hasUnresolvedTodos: false,
      todoItems: [],
      conflictingAdapters: [],
      checks: [],
    },
    bundleRawBytes: 0,
    bundleGzipBytes: 0,
    assetBytes: 0,
    startupMs: 0,
    smokeTtfbMs: 0,
    gitDiffSummary: {
      added: [],
      modified: [],
      deleted: [],
      totalFilesChanged: 0,
    },
    durationMs: 0,
    createdAt: new Date().toISOString(),
  };
}

export class EvalRunWorkflow extends WorkflowEntrypoint<Env, EvalWorkflowParams> {
  async run(
    event: Readonly<WorkflowEvent<EvalWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<{ runId: string; compositeScore: number }> {
    const {
      runId,
      model,
      provider,
      agentMode,
      taskIds,
      cliCommand,
    } = event.payload;
    const retryFailedCount = Math.max(1, event.payload.retryFailedCount ?? 1);
    const maxAttempts = 1 + retryFailedCount;
    const startedAt = new Date().toISOString();

    await step.do("init-eval-run", async () => {
      await createEvalRun(this.env.BENCH_DB, {
        id: runId,
        model,
        provider: provider as AgentProvider,
        agentMode,
        status: "running",
        taskIds,
        startedAt,
      });
    });

    const results: EvalTaskResult[] = [];
    for (const taskId of taskIds) {
      let current: EvalTaskResult | null = null;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (attempt > 1) {
          await step.sleep(`eval-retry-cooldown-${taskId}-a${attempt}`, "10 seconds");
        }

        const attemptJson = await step.do(
          attempt === 1 ? `eval-${taskId}` : `eval-${taskId}-attempt-${attempt}`,
          async () => {
            const doName =
              attempt === 1
                ? `${runId}-${taskId}`
                : `${runId}-${taskId}-attempt-${attempt}`;
            const stub = this.env.RUNNER_DO.get(this.env.RUNNER_DO.idFromName(doName));
            try {
              const taskRes = await stub.runEvalJob({
                runId,
                taskId,
                agent: {
                  provider: provider as AgentProvider,
                  model,
                  cliCommand,
                },
                retries: 0,
              });
              return JSON.stringify(taskRes);
            } catch (err) {
              const synthetic = buildSyntheticEvalError(
                runId,
                taskId,
                err instanceof Error ? err.message : String(err),
              );
              return JSON.stringify(synthetic);
            }
          },
        );

        const nextRes = JSON.parse(attemptJson) as EvalTaskResult;
        current = mergeEvalAttempt(current, nextRes, attempt);

        if (attempt > 1) {
          const attemptArtifactKey = `eval/${runId}/${taskId}.attempt-${attempt}.json`;
          await step.do(`persist-${taskId}-attempt-${attempt}`, async () => {
            await this.env.BENCH_ARTIFACTS.put(attemptArtifactKey, attemptJson, {
              httpMetadata: { contentType: "application/json" },
            });
          });
        }

        if (current.status === "passed") {
          break;
        }
      }

      const finalResult = current!;
      const artifactKey = `eval/${runId}/${taskId}.json`;

      await step.do(`persist-${taskId}`, async () => {
        await this.env.BENCH_ARTIFACTS.put(
          artifactKey,
          JSON.stringify(finalResult, null, 2),
          { httpMetadata: { contentType: "application/json" } },
        );
        await insertEvalTaskResult(this.env.BENCH_DB, {
          ...finalResult,
          runId,
          artifactKey,
        });
      });

      results.push({ ...finalResult, runId, artifactKey });
    }

    const compositeScore =
      results.length > 0
        ? Math.round(
            (results.reduce((s, r) => s + r.score.total, 0) / results.length) *
              10,
          ) / 10
        : 0;
    const avgCostPer1M =
      results.length > 0
        ? Math.round(
            (results.reduce(
              (s, r) => s + r.resources.estimatedCostPer1MOpsUsd,
              0,
            ) /
              results.length) *
              10000,
          ) / 10000
        : 0;

    await step.do("finalize-eval-run", async () => {
      await updateEvalRun(this.env.BENCH_DB, runId, {
        status: "completed",
        compositeScore,
        avgCostPer1M,
        finishedAt: new Date().toISOString(),
      });
      await this.env.BENCH_CACHE.delete("leaderboard:v1");
    });

    return { runId, compositeScore };
  }
}

export class MigrationMatrixWorkflow extends WorkflowEntrypoint<
  Env,
  MigrationWorkflowParams
> {
  async run(
    event: Readonly<WorkflowEvent<MigrationWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<{ runId: string; passed: number; failed: number }> {
    const {
      runId,
      frameworkIds,
      triggeredBy,
      refreshCfLatest,
      targetCfVersion,
      releaseVersion,
    } = event.payload;
    const retryFailedCount = Math.max(1, event.payload.retryFailedCount ?? 1);
    const maxAttempts = 1 + retryFailedCount;
    const startedAt = new Date().toISOString();

    await step.do("init-migration-run", async () => {
      await createMigrationRun(this.env.BENCH_DB, {
        id: runId,
        cfVersion: targetCfVersion ?? "pending",
        status: "running",
        totalFrameworks: frameworkIds.length,
        triggeredBy,
        startedAt,
      });
    });

    const resultsByFw = new Map<string, MigrationFrameworkResult>();
    let resolvedCfVersion = targetCfVersion ?? "unknown";

    const runBatch = async (
      targetIds: string[],
      attempt: number,
    ): Promise<void> => {
      const batchSize = 3;
      for (let i = 0; i < targetIds.length; i += batchSize) {
        const batch = targetIds.slice(i, i + batchSize);
        const stepName =
          attempt === 1
            ? `migrate-batch-${i}`
            : `migrate-retry-a${attempt}-batch-${i}`;

        const batchJson = await step.do(stepName, async () => {
          const batchRuns = await Promise.all(
            batch.map(async (fwId) => {
              const doName =
                attempt === 1
                  ? `${runId}-${fwId}`
                  : `${runId}-${fwId}-attempt-${attempt}`;
              const stub = this.env.RUNNER_DO.get(this.env.RUNNER_DO.idFromName(doName));
              try {
                return await stub.runMigrationJob({
                  runId,
                  frameworkIds: [fwId],
                  refreshCfLatest,
                  targetCfVersion,
                  retries: 0,
                });
              } catch (err) {
                const synthetic = buildSyntheticMigrationFailure(
                  runId,
                  fwId,
                  resolvedCfVersion,
                  err instanceof Error ? err.message : String(err),
                );
                return {
                  id: runId,
                  cfVersion: resolvedCfVersion,
                  status: "completed" as const,
                  totalFrameworks: 1,
                  passed: 0,
                  partial: 0,
                  failed: 1,
                  triggeredBy,
                  startedAt: new Date().toISOString(),
                  finishedAt: new Date().toISOString(),
                  results: [synthetic],
                } satisfies MigrationRunSummary;
              }
            }),
          );
          return JSON.stringify(batchRuns);
        });

        const parsedBatch = JSON.parse(batchJson) as MigrationRunSummary[];
        for (const summary of parsedBatch) {
          if (summary.cfVersion && summary.cfVersion !== "unknown") {
            resolvedCfVersion = summary.cfVersion;
          }
          for (const fwRes of summary.results ?? []) {
            const merged = mergeMigrationAttempt(
              resultsByFw.get(fwRes.frameworkId) ?? null,
              fwRes,
              attempt,
            );
            const canonicalKey = `migrate/${runId}/${fwRes.frameworkId}.json`;
            const persistStepName =
              attempt === 1
                ? `persist-migrate-${fwRes.frameworkId}`
                : `persist-migrate-${fwRes.frameworkId}-attempt-${attempt}`;

            await step.do(persistStepName, async () => {
              await this.env.BENCH_ARTIFACTS.put(
                `migrate/${runId}/${fwRes.frameworkId}.attempt-${attempt}.json`,
                JSON.stringify(fwRes, null, 2),
                { httpMetadata: { contentType: "application/json" } },
              );
              await this.env.BENCH_ARTIFACTS.put(
                canonicalKey,
                JSON.stringify(merged, null, 2),
                { httpMetadata: { contentType: "application/json" } },
              );
              await insertMigrationResult(this.env.BENCH_DB, {
                ...merged,
                runId,
                artifactKey: canonicalKey,
              });
            });

            resultsByFw.set(fwRes.frameworkId, {
              ...merged,
              runId,
              artifactKey: canonicalKey,
            });
          }
        }
      }
    };

    // Attempt 1 across all frameworks
    await runBatch(frameworkIds, 1);

    // Guaranteed rerun-at-least-once for any failing/partial framework in fresh Container DOs
    for (let attempt = 2; attempt <= maxAttempts; attempt++) {
      const failingIds = [...resultsByFw.values()]
        .filter((r) => r.status !== "pass")
        .map((r) => r.frameworkId);
      if (failingIds.length === 0) break;

      await step.sleep(`retry-cooldown-a${attempt}`, "15 seconds");
      await runBatch(failingIds, attempt);
    }

    const finalResults = [...resultsByFw.values()];
    const passed = finalResults.filter((r) => r.status === "pass").length;
    const partial = finalResults.filter((r) => r.status === "partial").length;
    const failed = finalResults.filter((r) => r.status === "fail").length;

    const finishedAt = new Date().toISOString();

    await step.do("finalize-migration-run", async () => {
      await updateMigrationRun(this.env.BENCH_DB, runId, {
        cfVersion: resolvedCfVersion,
        status: "completed",
        passed,
        partial,
        failed,
        finishedAt,
      });
      await Promise.all([
        this.env.BENCH_CACHE.delete("migration:latest:v1"),
        this.env.BENCH_CACHE.delete("migration:history:v1"),
      ]);
      if (releaseVersion) {
        await updateCfRelease(this.env.BENCH_DB, releaseVersion, {
          status: "completed",
          migrationRunId: runId,
        });
      }
    });

    if (this.env.ALERT_WEBHOOK_URL) {
      await step.do("notify-migration-alerts", async () => {
        try {
          const runs = await listMigrationRunsSlim(this.env.BENCH_DB, 20);
          const headRun: MigrationRunSummary & { results: MigrationFrameworkResult[] } = {
            id: runId,
            cfVersion: resolvedCfVersion,
            status: "completed",
            totalFrameworks: frameworkIds.length,
            passed,
            partial,
            failed,
            triggeredBy,
            startedAt,
            finishedAt,
            results: finalResults,
          };
          const baseRun = selectComparisonBaseRun(
            runs,
            headRun,
            FRAMEWORK_SPECS.length,
          );
          const diff = baseRun
            ? diffMigrationRuns(baseRun, headRun, FRAMEWORK_SPECS)
            : null;
          const { weightedScore } = computeMigrationRunScore(
            finalResults,
            FRAMEWORK_SPECS,
          );
          await notifyMigrationCompletion(this.env, {
            headRun,
            diff,
            weightedScore,
          });
        } catch {
          // Never fail a completed benchmark workflow on outbound alert errors
        }
      });
    }

    return { runId, passed, failed };
  }
}
