import type { CliUsabilityReport } from "./cli-usability.ts";
import type { TaskConfigSpec } from "./built-config.ts";
import type { ApiContract, ContractObservation } from "./contract.ts";
import type { CronRecord } from "./cron.ts";
import type { DesignFingerprint } from "./design.ts";
import type { EfficiencyResult } from "./efficiency-score.ts";
import type { ScaleProfile } from "./usage.ts";
import type { MeasuredUsage } from "./usage-spans.ts";

export type CloudflarePrimitive =
  | "worker"
  | "durable-object-sqlite"
  | "durable-object-ws-hibernation"
  | "durable-object-alarms"
  | "d1"
  | "d1-fts5"
  | "r2"
  | "kv"
  | "queues"
  | "workflows"
  | "cache-api"
  | "worker-loader"
  | "streams"
  | "containers";

export type AgentProvider =
  | "anthropic"
  | "openai"
  | "google"
  | "openrouter"
  | "cf-ai-gateway"
  | "cli"
  | "reference";

export interface AgentConfig {
  provider: AgentProvider;
  model: string;
  cliCommand?: string;
  maxTurns?: number;
  timeoutMs?: number;
  workspaceOverrideDir?: string;
}

export interface TaskSlaTarget {
  targetP99Ms: number;
  targetRps: number;
  targetStartupMs: number;
  maxBundleGzipBytes: number;
  targetCostPer1MUsd: number;
  maxD1RowsPerOp: number;
  maxDoStorageBytes: number;
  maxOriginRatio?: number;
}

export interface EvalTaskSpec {
  id: string;
  name: string;
  tagline: string;
  difficulty: "frontier" | "extreme";
  primitives: CloudflarePrimitive[];
  requiredBindings: string[];
  requiredExports: string[];
  prompt: string;
  sla: TaskSlaTarget;
  workloadOps: number;
  checkWeights: {
    functional: number;
    concurrency: number;
    faultTolerance: number;
  };
  /**
   * Requirements on the project's evaluated configuration (Build Output),
   * optionally across several build contexts such as a mode or a Preview.
   */
  config?: TaskConfigSpec;
  /** Every response field, header and message the grader reads, with its meaning. Rendered into the brief. */
  contract?: ApiContract;
  /**
   * The production scale the task is designed for. Phase ids match the phases
   * the task's grader meters; projecting measured usage onto it gives the bill
   * a candidate is scored on.
   */
  scale?: ScaleProfile;
  /**
   * What the app may cost at `scale`. Unlike the cost score, which grades a
   * bill against the reference's, this is a requirement: an app over budget
   * has not passed, however correct it is.
   */
  budget?: TaskBudget;
  /**
   * Whether the brief has the "Peak traffic" section, which lists
   * `scale.peaks` and says that they are checked and how. It has by default.
   * Without it the check is the same and still required, so the task's own
   * description has to give the rates: an app that cannot take traffic its
   * brief describes has not done what was asked, whether or not the brief
   * said anyone would look. What the section adds is the warning, and a
   * task without it asks whether a design is built for the peak unwarned.
   */
  peakSection?: boolean;
  /**
   * What the brief says about how the suite goes about its work, where
   * knowing that is knowing what to build: when the peak comes, what it is
   * made of, when the bill is read. It follows the description in the
   * brief. It is kept apart from `prompt` so that a variant can leave it
   * out and a test can show that nothing else changed.
   */
  testing?: string;
  /**
   * Whether the brief carries `testing`. It does by default. Without it the
   * suite does exactly what it did, so the description has to give the
   * facts of the service that the suite is a small copy of, and what is
   * withheld is only that somebody will reproduce them.
   */
  testingSection?: boolean;
  /**
   * The task this one is a variant of. A variant is graded by the same
   * grader, against the same reference and the same baseline; only what its
   * brief says differs, so a difference in results is a difference the brief
   * made.
   */
  variantOf?: string;
}

export interface TaskBudget {
  /** The marginal monthly bill at the task's scale that the app must not exceed. */
  monthlyUsd: number;
  /**
   * Whether the brief tells the agent. Stated (the default), the task asks
   * "can it build to a budget?" and the budget is a requirement. Unstated,
   * it asks "does it build economically when nobody asks?": the bill is
   * compared with the same figure and the answer recorded, and an app over
   * it has still passed, because nobody may be failed on a number they were
   * not given.
   */
  stated?: boolean;
}

export interface LatencyHistogram {
  count: number;
  errors: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
  rps: number;
}

export interface ResourceMetrics {
  bundleRawBytes: number;
  bundleGzipBytes: number;
  assetBytes: number;
  startupCpuMs: number;
  startupWallMs: number;
  cpuMsPerReq: number;
  d1Queries: number;
  d1RowsRead: number;
  d1RowsWritten: number;
  d1DbBytes: number;
  doRequests: number;
  doSqliteRowsRead: number;
  doSqliteRowsWritten: number;
  doSqliteDbBytes: number;
  kvReads: number;
  kvWrites: number;
  r2ClassAOps: number;
  r2ClassBOps: number;
  r2StoredBytes: number;
  queueMessages: number;
  workflowSteps: number;
  originHits: number;
  workloadOps: number;
  estimatedCostPer1MOpsUsd: number;
  costBreakdownUsd?: Record<string, number>;
}

export interface CheckResult {
  id: string;
  name: string;
  /**
   * `efficiency` is a requirement on the measured bill. It must pass for the
   * task to pass, and it is kept out of the correctness score: an app that
   * does the right thing expensively is correct and over budget, not wrong.
   */
  category: "functional" | "concurrency" | "fault" | "architecture" | "efficiency";
  passed: boolean;
  weight: number;
  durationMs: number;
  detail?: string;
  /**
   * Recorded and reported, and not required for the task to pass. For a
   * measurement against a figure the brief did not state.
   */
  advisory?: boolean;
}

export type ScoreGrade = "S" | "A" | "B" | "C" | "D" | "F";

export interface FrontierScoreBreakdown {
  total: number;
  correctness: number;
  speed: number;
  resourceEfficiency: number;
  architecture: number;
  grade: ScoreGrade;
  gatedByCorrectness: boolean;
}

export interface EvalTaskResult {
  id: string;
  runId: string;
  taskId: string;
  status: "passed" | "partial" | "failed" | "error";
  score: FrontierScoreBreakdown;
  latency: LatencyHistogram;
  resources: ResourceMetrics;
  checks: CheckResult[];
  agentTurns?: number;
  agentDurationMs?: number;
  /** How the agent used the `cf` CLI during its session; absent for reference runs. */
  cli?: CliUsabilityReport;
  /** Binding usage measured from runtime spans while the grader ran. */
  usage?: MeasuredUsage;
  /** Projected bill at the task's scale, and how it compares with the reference solution's. */
  efficiency?: EfficiencyResult;
  /** What the grader read from the app, checked against the task's contract. */
  contract?: ContractObservation;
  /** Which products the solution declares and which its measured workload used. */
  design?: DesignFingerprint;
  /** What the harness fired of the app's cron triggers, when it declares any. */
  cron?: CronRecord;
  evalDurationMs: number;
  attempts?: number;
  retried?: boolean;
  flakyRecovered?: boolean;
  firstAttemptStatus?: EvalTaskResult["status"];
  artifactKey?: string;
  errorMessage?: string;
  createdAt: string;
}

export interface EvalRunSummary {
  id: string;
  model: string;
  provider: AgentProvider;
  agentMode: string;
  status: "queued" | "running" | "completed" | "failed";
  taskIds: string[];
  compositeScore: number;
  avgCostPer1M: number;
  startedAt: string;
  finishedAt?: string;
  results?: EvalTaskResult[];
}

export interface LeaderboardRow {
  model: string;
  provider: AgentProvider;
  latestRunId: string;
  tasksAttempted: number;
  tasksPassed: number;
  compositeScore: number;
  correctnessAvg: number;
  speedAvg: number;
  resourceAvg: number;
  architectureAvg: number;
  avgP99Ms: number;
  avgRps: number;
  avgCostPer1M: number;
  lastRunAt: string;
}

export type FrameworkCategory =
  | "fullstack"
  | "frontend"
  | "docs-ssg"
  | "ai-cms"
  | "wrangler-migration";
export type MigrationMode = "autoconfig" | "wrangler-migrate";
export type AudienceTier = "T1" | "T2" | "T3" | "T4" | "T5";
export type CfRegistryStatus =
  | "supported"
  | "unsupported"
  | "rejected"
  | "unregistered";

export interface NpmDependencyWeight {
  pkg: string;
  weight: number;
}

export type PopularityMethod =
  | "direct-npm"
  | "weighted-dependencies"
  | "non-npm"
  | "fixture";

export type FrameworkNpmPopularitySpec =
  | {
      method: "direct-npm";
      generatorPackage: string;
      corePackage: string;
      generatorIsDevDep?: boolean;
    }
  | {
      method: "weighted-dependencies";
      generatorPackage: string;
      baselineGeneratorPackage: string;
      dependencyWeights: NpmDependencyWeight[];
      generatorIsDevDep?: boolean;
    }
  | {
      method: "non-npm" | "fixture";
      note: string;
    };

export interface NpmDependencyAttributionDetail {
  pkg: string;
  weight: number;
  rawDownloads30d: number;
  attributedDownloads30d: number;
}

export interface FrameworkPopularityMetrics {
  method: PopularityMethod;
  npmRank: number | null;
  popularityScore: number | null;
  tier: AudienceTier | null;
  generatorPackage: string | null;
  generatorIsDevDep: boolean;
  generatorDownloads30d: number | null;
  effectiveGeneratorDownloads30d: number | null;
  corePackage: string | null;
  coreDownloads30d: number | null;
  coreScore: number | null;
  generatorScore: number | null;
  baselineGeneratorPackage?: string;
  baselineGeneratorDownloads30d?: number;
  generatorShareRatio?: number;
  dependencyBreakdown?: NpmDependencyAttributionDetail[];
  note?: string;
  fetchedAt: string;
  source: "live-npm" | "snapshot";
}

export interface FrameworkPopularityMeta {
  fetchedAt: string;
  source: "live-npm" | "snapshot";
  rankedCount: number;
  totalCount: number;
}

export interface FrameworkMigrationSpec {
  id: string;
  name: string;
  category: FrameworkCategory;
  migrationMode: MigrationMode;
  audienceTier?: AudienceTier;
  audienceScore?: number;
  cfRegistryStatus?: CfRegistryStatus;
  npmPopularitySpec?: FrameworkNpmPopularitySpec;
  popularity?: FrameworkPopularityMetrics;
  generatorPackage: string;
  generatorCommand: string;
  installCommand?: string;
  expectedAdapter: string;
  expectedConfigFiles: string[];
  smokePaths: string[];
  smokeContentMarkers: string[];
  supportsSsr: boolean;
  notes?: string;
}

export type MigrationStageName =
  | "generate"
  | "migrate"
  | "audit"
  | "build"
  | "deploy_dry_run"
  | "workers_check"
  | "smoke_test";

export interface MigrationStageResult {
  stage: MigrationStageName;
  status: "pass" | "fail" | "skip";
  durationMs: number;
  exitCode?: number;
  summary: string;
  stdoutSnippet?: string;
  stderrSnippet?: string;
}

export interface TransferAuditCheck {
  id: string;
  label: string;
  passed: boolean;
  severity: "required" | "recommended";
  detail: string;
}

export interface TransferAuditReport {
  passed: boolean;
  requiredPassed: number;
  requiredTotal: number;
  recommendedPassed: number;
  recommendedTotal: number;
  hasCloudflareConfig: boolean;
  hasBuildOutput: boolean;
  hasExpectedAdapter: boolean;
  hasModuleType: boolean;
  hasUnresolvedTodos: boolean;
  todoItems: string[];
  conflictingAdapters: string[];
  checks: TransferAuditCheck[];
}

export type FailureClassification =
  | "none"
  | "generator_error"
  | "framework_unsupported"
  | "detection_failed"
  | "install_failed"
  | "config_incomplete"
  | "build_failed"
  | "build_output_invalid"
  | "dry_run_failed"
  | "startup_check_failed"
  | "runtime_smoke_failed"
  | "timeout";

export interface GitDiffSummary {
  added: string[];
  modified: string[];
  deleted: string[];
  totalFilesChanged: number;
}

export interface MigrationFrameworkResult {
  id: string;
  runId: string;
  frameworkId: string;
  frameworkName: string;
  category: FrameworkCategory;
  migrationMode: MigrationMode;
  generatorVersion: string | null;
  frameworkVersion: string | null;
  cfVersion: string;
  status: "pass" | "partial" | "fail";
  failedStage: MigrationStageName | null;
  failureClass: FailureClassification;
  stages: MigrationStageResult[];
  transferAudit: TransferAuditReport;
  bundleRawBytes: number;
  bundleGzipBytes: number;
  assetBytes: number;
  startupMs: number;
  smokeTtfbMs: number;
  gitDiffSummary: GitDiffSummary;
  attempts?: number;
  retried?: boolean;
  flakyRecovered?: boolean;
  firstAttemptStatus?: MigrationFrameworkResult["status"];
  firstAttemptFailureClass?: FailureClassification;
  artifactKey?: string;
  durationMs: number;
  createdAt: string;
}

export interface CfReleaseRecord {
  version: string;
  distTag: string;
  source: string;
  detectedAt: string;
  migrationRunId?: string | null;
  status: "detected" | "triggered" | "completed" | "failed" | "seeded";
}

export interface MigrationRunSummary {
  id: string;
  cfVersion: string;
  status: "queued" | "running" | "completed" | "failed";
  totalFrameworks: number;
  passed: number;
  partial: number;
  failed: number;
  triggeredBy: string;
  startedAt: string;
  finishedAt?: string;
  results?: MigrationFrameworkResult[];
}

export interface MigrationResultLite {
  frameworkId: string;
  frameworkName: string;
  status: MigrationFrameworkResult["status"];
  failedStage: MigrationStageName | null;
  failureClass: FailureClassification;
  generatorVersion: string | null;
  frameworkVersion: string | null;
  cfVersion: string;
  bundleGzipBytes: number;
  startupMs: number;
  smokeTtfbMs: number;
  stages?: MigrationStageResult[];
}

export type MigrationRunWithLiteResults = Omit<MigrationRunSummary, "results"> & {
  results: MigrationResultLite[];
};

export type FrameworkDiffChange =
  | "improved"
  | "regressed"
  | "stage_improved"
  | "stage_regressed"
  | "unchanged"
  | "added"
  | "removed";

export interface FrameworkMigrationDelta {
  frameworkId: string;
  frameworkName: string;
  popularityScore: number | null;
  npmRank: number | null;
  change: FrameworkDiffChange;
  baseStatus: MigrationFrameworkResult["status"] | null;
  headStatus: MigrationFrameworkResult["status"] | null;
  baseFailedStage: MigrationStageName | null;
  headFailedStage: MigrationStageName | null;
  baseFailureClass: FailureClassification | null;
  headFailureClass: FailureClassification | null;
  baseGeneratorVersion: string | null;
  headGeneratorVersion: string | null;
  generatorVersionChanged: boolean;
  basePassedStages: number;
  headPassedStages: number;
  bundleGzipDeltaBytes: number | null;
  smokeTtfbDeltaMs: number | null;
}

export interface MigrationRunDiffRunMeta {
  id: string;
  cfVersion: string;
  startedAt: string;
  triggeredBy: string;
  passed: number;
  partial: number;
  failed: number;
  totalFrameworks: number;
  score: number;
}

export interface MigrationRunDiff {
  baseRun: MigrationRunDiffRunMeta;
  headRun: MigrationRunDiffRunMeta;
  cfVersionChanged: boolean;
  scoreDelta: number;
  functionalDelta: number;
  improvedCount: number;
  regressedCount: number;
  stageImprovedCount: number;
  stageRegressedCount: number;
  generatorChangedCount: number;
  unchangedCount: number;
  deltas: FrameworkMigrationDelta[];
}

export interface MigrationTrendPoint {
  runId: string;
  cfVersion: string;
  triggeredBy: string;
  status: MigrationRunSummary["status"];
  startedAt: string;
  finishedAt?: string;
  totalFrameworks: number;
  catalogSize: number;
  isFullMatrix: boolean;
  functionalCount: number;
  partialCount: number;
  failedCount: number;
  passRatePct: number;
  weightedScore: number;
  stageDepthScore: number;
  scoreDeltaFromPrev: number | null;
  functionalDeltaFromPrev: number | null;
  improvedIds: string[];
  regressedIds: string[];
}

export interface MigrationHistoryResponse {
  catalogSize: number;
  points: MigrationTrendPoint[];
  latestDiff: MigrationRunDiff | null;
}

export interface LiveRunEvent {
  runId: string;
  seq?: number;
  kind: "eval" | "migration";
  timestamp: string;
  level: "info" | "warn" | "error" | "success";
  stage: string;
  targetId: string;
  message: string;
  data?: Record<string, unknown>;
}
