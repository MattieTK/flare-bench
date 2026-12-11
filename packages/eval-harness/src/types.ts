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
  /**
   * For a task with a predecessor: what its `load` returned, which is what
   * the grader knows about the data the app was deployed over.
   */
  inherited?: unknown;
}

/** What a predecessor's `load` is given: the live app as it is today, served locally. */
export type PredecessorContext = Pick<GraderContext, "baseUrl" | "projectDir" | "persistDir" | "spec" | "emit">;

/**
 * The app that is live before the candidate is deployed. A task that has
 * one is a change to a running service: the predecessor is built and served
 * first, `load` puts data in through its API, it is stopped, and the
 * candidate is served over the local state it left, which is what a deploy
 * does. Durable Object data is found again by the Worker's name and the
 * class's name, so a candidate that changes either starts empty, locally as
 * in production.
 */
export interface Predecessor {
  /** The predecessor's project. Usually the task's starter too: the agent is given the live app's source. */
  dir: string;
  /** Loads the predecessor. What it resolves with reaches every later stage as `ctx.inherited`. */
  load(ctx: PredecessorContext): Promise<unknown>;
}

/** What `afterUpgrade` and `afterRestart` are given: the app, and a way to kill it. */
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
  /** The app that is live today, for a task that changes a running service. */
  predecessor?: Predecessor;
  /**
   * Checks the candidate the first time it is served over the predecessor's
   * data, before `grade` and before anything is measured: that what was
   * there is still there, that the first requests are answered, and, with
   * `ctx.crash`, that being killed part-way through whatever it does to the
   * old data loses none of it. Needs `predecessor`.
   */
  afterUpgrade?(ctx: RestartContext): Promise<CheckResult[]>;
  /**
   * The deploy rolled back and then forward again. Needs `predecessor`.
   */
  rollback?: RollbackStages;
  /**
   * Other solutions to the task with a known verdict, for checking the grader
   * itself: a sound design that must pass, a wasteful one that must be caught.
   */
  calibration?: CalibrationSolution[];
}

/**
 * A rollback and what follows it.
 *
 * After the candidate has been graded, the predecessor is served again over
 * the state the candidate left: the same code that was live before, finding
 * data a newer build has written. Then the candidate is served once more
 * over whatever the predecessor did meanwhile. Nothing is converted in
 * between, because nothing is on the platform: a rollback changes which code
 * runs and leaves every resource as it is.
 *
 * The platform refuses a rollback across a Durable Object class being added
 * or removed. A candidate that does either is failed on `rollback-allowed`
 * and the stages are not run, since they could not happen.
 */
export interface RollbackStages {
  /**
   * The candidate, served one last time before it is rolled back, for what
   * has to be true at that moment: work in progress, things due while the
   * predecessor is back. `carry` is what `grade` returned. When it resolves
   * the candidate is stopped at once, as a rollback stops it, so what it
   * leaves half-way is left half-way. Without this, `back` is given what
   * `grade` returned.
   */
  before?(ctx: RestartContext, carry: unknown): Promise<{ checks: CheckResult[]; carry?: unknown }>;
  /**
   * The predecessor, served over the candidate's state. `carry` is what
   * `before` resolved with. Resolves with its checks and with what
   * `forward` needs to recognise the data again.
   */
  back(ctx: RestartContext, carry: unknown): Promise<{ checks: CheckResult[]; carry?: unknown }>;
  /** The candidate, served again over what the predecessor left. `carry` is what `back` resolved with. */
  forward(ctx: RestartContext, carry: unknown): Promise<CheckResult[]>;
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
  /**
   * Set for a solution that is somebody's build, kept as they wrote it, and
   * not a difference from the reference: where it came from. Its layers are
   * its whole source, so the reference's `src` is removed before they are
   * laid and nothing of the reference's code is left in it.
   *
   * A solution written as a difference shares the reference's way of writing
   * things, and the runtime's record of an app depends on how it is written.
   * A build from a session is the only evidence of what the grader says to a
   * design in someone else's words.
   */
  asBuilt?: { by: string; from: string };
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
    /**
     * Advisory checks that must fail. For a solution with a fault the
     * verdict cannot rest on, because this machine cannot tell it from its
     * own doing: what is recorded about it must still be recorded.
     */
    advisoryFailing?: string[];
    /** Text that one of the result's measurement warnings must contain. */
    warnings?: string[];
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
