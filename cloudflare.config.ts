import {
  bindings,
  defineConfig,
  defineContainer,
  exports as cfExports,
  triggers,
} from "cf/config";
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

const WORKER_NAME = "flare-bench";

const runnerContainer = defineContainer({
  name: "flare-bench-runner",
  schedulingPolicy: "durable-object",
  images: {
    runner: {
      dockerfile: "./containers/runner/Dockerfile",
      buildContext: ".",
    },
  },
});

export default defineConfig(({ mode }) => {
  const isTest = mode === "test";

  return {
    worker: {
      name: WORKER_NAME,
      entrypoint,
      compatibilityDate: "2026-12-03",
      compatibilityFlags: ["nodejs_compat"],
      domains: isTest ? undefined : ["flare-bench.tk.gg"],
      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/api/*"],
      },
      observability: {
        enabled: true,
      },
      exports: {
        BenchmarkRunnerDO: cfExports.durableObject(
          isTest
            ? { storage: "sqlite" }
            : { storage: "sqlite", container: runnerContainer },
        ),
        EvalRunWorkflow: cfExports.workflow({
          name: "eval-run-workflow",
          limits: { steps: 200 },
          concurrency: { limit: 10 },
        }),
        MigrationMatrixWorkflow: cfExports.workflow({
          name: "migration-matrix-workflow",
          limits: { steps: 200 },
          concurrency: { limit: 5 },
        }),
      },
      env: {
        BENCH_DB: bindings.d1({ name: "flare-bench-db" }),
        BENCH_ARTIFACTS: bindings.r2({ name: "flare-bench-artifacts" }),
        BENCH_CACHE: bindings.kv(),
        RUNNER_DO: bindings.durableObject({
          worker: WORKER_NAME,
          exportName: "BenchmarkRunnerDO",
        }),
        EVAL_WORKFLOW: bindings.workflow({
          name: "eval-run-workflow",
          worker: WORKER_NAME,
          exportName: "EvalRunWorkflow",
        }),
        MIGRATION_WORKFLOW: bindings.workflow({
          name: "migration-matrix-workflow",
          worker: WORKER_NAME,
          exportName: "MigrationMatrixWorkflow",
        }),
        LOADER: bindings.workerLoader(),
        ASSETS: bindings.assets(),
        BENCH_ENV: bindings.text(mode ?? "production"),
      },
      triggers: [
        triggers.scheduled({ schedule: "*/15 * * * *" }),
        triggers.scheduled({ schedule: "0 4 * * *" }),
      ],
    },
    containers: isTest ? [] : [runnerContainer],
  };
});
