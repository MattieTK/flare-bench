import type { BenchmarkRunnerDO } from "./container-do.ts";

export interface EvalWorkflowParams {
  runId: string;
  model: string;
  provider: string;
  agentMode: string;
  taskIds: string[];
  cliCommand?: string;
  retryFailedCount?: number;
}

export interface MigrationWorkflowParams {
  runId: string;
  frameworkIds: string[];
  triggeredBy: string;
  refreshCfLatest?: boolean;
  retryFailedCount?: number;
  targetCfVersion?: string;
  releaseVersion?: string;
}

export interface Env {
  BENCH_DB: D1Database;
  BENCH_ARTIFACTS: R2Bucket;
  BENCH_CACHE: KVNamespace;
  RUNNER_DO: DurableObjectNamespace<BenchmarkRunnerDO>;
  EVAL_WORKFLOW: Workflow<EvalWorkflowParams>;
  MIGRATION_WORKFLOW: Workflow<MigrationWorkflowParams>;
  LOADER: WorkerLoader;
  ASSETS?: Fetcher;
  BENCH_ENV: string;
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  GOOGLE_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  RELEASE_WEBHOOK_SECRET?: string;
  ALERT_WEBHOOK_URL?: string;
  PUBLIC_BASE_URL?: string;
}
