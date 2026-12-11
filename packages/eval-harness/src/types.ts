import type {
  AgentConfig,
  CheckResult,
  EvalTaskSpec,
  LatencyHistogram,
  LiveRunEvent,
} from "@flare-bench/core";
import type { PhaseMeter } from "./usage-meter.ts";

export interface GraderContext {
  baseUrl: string;
  projectDir: string;
  persistDir: string;
  spec: EvalTaskSpec;
  /**
   * Brackets workload phases so usage can be attributed to them. Wrap each
   * class of operation the task's scale profile names; leave setup and
   * correctness probes outside.
   */
  meter: PhaseMeter;
  /**
   * Marks a value the grader got without `fetch` (a parsed WebSocket message)
   * as a response on a contract endpoint, so reads of it are recorded like
   * reads of a fetched body. Returns the value to use in its place.
   */
  observe: <T>(endpoint: string, value: T) => T;
  emit: (
    level: "info" | "warn" | "error" | "success",
    message: string,
    data?: Record<string, unknown>,
  ) => void;
}

/** What `afterRestart` is given: the restarted app, and a way to kill it. */
export interface RestartContext extends GraderContext {
  /**
   * Kills the app without warning, the way a failing host does: no signal it
   * can handle, requests in flight cut off, nothing given time to finish.
   * Then starts it again over the same local state and resolves with its new
   * base URL. A stop and start loses what was only in memory; this also
   * loses whatever was going to be written a moment later. Rejects if the app
   * does not come back.
   */
  crash(): Promise<string>;
}

export interface GraderResult {
  checks: CheckResult[];
  latency: LatencyHistogram;
  workloadOps: number;
  originHits?: number;
  estimatedDoRequests?: number;
  estimatedQueueMessages?: number;
  estimatedWorkflowSteps?: number;
  estimatedKvReads?: number;
  estimatedKvWrites?: number;
  estimatedR2ClassAOps?: number;
  estimatedR2ClassBOps?: number;
  estimatedD1Queries?: number;
  estimatedD1RowsRead?: number;
  estimatedD1RowsWritten?: number;
  notes?: string[];
  /** Handed to `afterRestart`: what the grader needs to recognise its own data again. */
  carry?: unknown;
}

export interface TaskGraderModule {
  taskId: string;
  starterDir: string;
  referenceDir: string;
  grade(ctx: GraderContext): Promise<GraderResult>;
  /**
   * Checks the app as built for another context (a mode, a Preview), served
   * locally at `ctx.baseUrl`. Called once for each of the task's contexts
   * marked `probe`. Local state is shared with the production run, so use
   * ids that cannot collide with it.
   */
  probeContext?(contextId: string, ctx: GraderContext): Promise<CheckResult[]>;
  /**
   * Checks the app after its server has been stopped and started again over
   * the same local state, as it is after a deploy or an eviction: whatever
   * lived only in memory is gone. `carry` is what `grade` returned.
   */
  afterRestart?(ctx: RestartContext, carry: unknown): Promise<CheckResult[]>;
  /**
   * Other solutions to the task with a known verdict, for checking the grader
   * itself: a sound design that must pass, a wasteful one that must be caught.
   */
  calibration?: CalibrationSolution[];
}

export interface CalibrationSolution {
  id: string;
  /** What the design is, in a sentence. */
  design: string;
  /**
   * Directories laid over a copy of the reference, in order. A solution is
   * written as its difference from the reference, so the parts that are not
   * the point (the HTTP layer, the project files) cannot drift apart.
   */
  layers: string[];
  expect: {
    status: "passed" | "partial" | "failed";
    /** Checks that must fail, and no others outside architecture. */
    failing?: string[];
    /**
     * Checks that may fail or pass without the grader being wrong. For a
     * solution so slow that whether it finishes a timed step depends on the
     * machine: the verdict that matters is in `status` and `failing`.
     */
    mayFail?: string[];
    /**
     * The measured bill as a multiple of the reference's must fall in this
     * range. For a solution whose point is what it costs: a verdict alone
     * does not notice a meter that has started to miss part of the bill.
     */
    costRatio?: { min: number; max: number };
    /** Efficiency findings the result must carry, by id. */
    findings?: string[];
  };
}

export interface EvaluateTaskOptions {
  runId?: string;
  agent: AgentConfig;
  keepWorkspace?: boolean;
  /**
   * Grade `agent.workspaceOverrideDir` as it stands: an agent session already
   * ran against it elsewhere (a harness adapter, or a handoff). Carries what
   * that session left behind so the result includes it.
   */
  session?: {
    /** CLI recorder log written during the session. */
    cliLogFile?: string;
    startedAt?: string;
    turns?: number;
    durationMs?: number;
  };
  /** Project the bill but do not score it against the stored reference baseline (used while re-measuring one). */
  ignoreBaseline?: boolean;
  onEvent?: (ev: LiveRunEvent) => void;
}

export interface EvaluateAllOptions extends EvaluateTaskOptions {
  taskIds?: string[];
  retryFailedCount?: number;
}
