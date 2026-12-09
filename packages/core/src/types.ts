import type { CliUsabilityReport } from "./cli-usability.ts";
import type { TaskConfigSpec } from "./built-config.ts";
import type { ApiContract, ContractObservation } from "./contract.ts";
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
  category: "functional" | "concurrency" | "fault" | "architecture";
  passed: boolean;
  weight: number;
  durationMs: number;
  detail?: string;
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
