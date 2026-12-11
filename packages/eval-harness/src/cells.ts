import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative } from "node:path";
import {
  describeEgress,
  getEvalTaskById,
  getHarnessSpec,
  gradingOf,
  gradingsOf,
  resolveModel,
  telemetryFromHandoff,
  type AgentProvider,
  type AgentTelemetry,
  type CellResult,
  type ContainerProvenance,
  type EgressPolicy,
  type EgressRecord,
  type EvalTaskResult,
  type ExperimentCell,
  type HandoffReport,
  type HarnessId,
  type LiveRunEvent,
} from "@flare-bench/core";
import { installDevRegistryWrapper, installRecorderWrapper, placeRecorder, recorderEnv } from "./cli-recorder/index.ts";
import { confineSession, sessionEgressPolicy, type ConfinedSession, type ConfineOptions } from "./egress-proxy.ts";
import { getHarnessAdapter } from "./harnesses/adapters.ts";
import { buildTaskBrief, type PortRange } from "./harnesses/brief.ts";
import { runHarnessSession, type HarnessSessionResult } from "./harnesses/session.ts";
import {
  installSkillsDirectory,
  renderSkillsIndex,
  resolveSkillsVariant,
  type ResolveSkillsOptions,
} from "./harnesses/skills.ts";
import { referenceFingerprint } from "./baseline.ts";
import { ensureWorkspaceDependencies, evaluateTask } from "./runner.ts";
import { getTaskModule } from "./tasks/registry.ts";

/**
 * A cell is one (task, harness, model, skills, trial) run. Everything it
 * produces lives under one directory, so a cell can be inspected, re-graded or
 * shipped as an artifact on its own:
 *
 *   <workRoot>/<cell id>/
 *     cell.json        the cell and how it was staged
 *     brief.md         the exact prompt the agent received
 *     workspace/       the project the agent worked in (its own node_modules)
 *     session/         transcript, stderr, the command, the agent's private home
 *     skills/          skills handed to a harness with no skills mechanism
 *     cli.jsonl        every cf / wrangler invocation the agent made
 *     egress.jsonl     every host the session asked the network for (allowlist runs)
 *     handoff.json     what a handoff driver reported
 *     result.json      the graded CellResult: the latest grading
 *     gradings/        each earlier grading's result.json in full, numbered from 1
 */
export interface CellPaths {
  root: string;
  cellFile: string;
  briefFile: string;
  workspace: string;
  session: string;
  skills: string;
  cliLog: string;
  /** Every request the session made of the network, when it ran behind an allowlist. */
  egressLog: string;
  handoffFile: string;
  resultFile: string;
  /** Where a result is kept when the cell is graded again. */
  gradingsDir: string;
  /** Scratch copy of the workspace that grading builds and serves. */
  gradeDir: string;
}

export function cellPaths(workRoot: string, cellId: string): CellPaths {
  const root = join(workRoot, cellId);
  return {
    root,
    cellFile: join(root, "cell.json"),
    briefFile: join(root, "brief.md"),
    workspace: join(root, "workspace"),
    session: join(root, "session"),
    skills: join(root, "skills"),
    cliLog: join(root, "cli.jsonl"),
    egressLog: join(root, "egress.jsonl"),
    handoffFile: join(root, "handoff.json"),
    resultFile: join(root, "result.json"),
    gradingsDir: join(root, "gradings"),
    gradeDir: join(root, "grade"),
  };
}

export interface CellRunOptions {
  /** Directory that holds one folder per cell. */
  workRoot: string;
  skillsOptions: ResolveSkillsOptions;
  isolation?: "auto" | "home" | "flags";
  /** Harness executable overrides (a pinned install, or a stand-in under test). */
  bins?: Partial<Record<HarnessId, string>>;
  /** Extra variables for agent sessions. */
  sessionEnv?: Record<string, string>;
  /** Run agent sessions as this user (see `HarnessSessionOptions.runAs`). */
  runAs?: string;
  /**
   * Confine sessions' network. With `allowlist`, a session reaches its
   * harness's model endpoint and the hosts in `allow`, through a recording
   * proxy, and nothing else; the harness's own web tools are turned off.
   * Needs `runAs` and a cell container: the packet filter is per user.
   */
  egress?: EgressPolicy;
  graceMs?: number;
  onEvent?: (ev: LiveRunEvent) => void;
  /** Keep the grading copy of the workspace (for debugging a grader). */
  keepGradeDir?: boolean;
  /** Seams for tests: the default installs real dependencies and runs the real grader. */
  installDeps?: (workspaceDir: string) => void;
  evaluate?: typeof evaluateTask;
  confine?: (options: ConfineOptions) => Promise<ConfinedSession>;
}

export interface StagedCell {
  cell: ExperimentCell;
  paths: CellPaths;
  /** The full prompt for the agent. */
  brief: string;
  stagedAt: string;
  /** True when the workspace's own `cf` records invocations without help from the environment. */
  cliRecorded: boolean;
  skillBundles: Array<{ id: string; ref: string | null; verified: boolean }>;
  /** Local ports the brief reserves for this session. Absent on cells staged before ports were assigned. */
  ports?: PortRange;
}

interface CellFile {
  cell: ExperimentCell;
  stagedAt: string;
  cliRecorded: boolean;
  skillBundles: StagedCell["skillBundles"];
  ports?: PortRange;
}

const PORT_BLOCK = 10;
const PORT_BASE = 20_000;
const PORT_BLOCKS = 2_500;

/**
 * Picks a block of ports for a cell: a position derived from the cell's id,
 * moved past any block another cell under the same work root already holds.
 * Cells under different work roots can still land on the same block; with a
 * few sessions at once that is a one-in-hundreds chance, not a certainty.
 */
export function reservePorts(workRoot: string, cellId: string): PortRange {
  const taken = new Set<number>();
  if (existsSync(workRoot)) {
    for (const entry of readdirSync(workRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === cellId) continue;
      try {
        const file = JSON.parse(readFileSync(join(workRoot, entry.name, "cell.json"), "utf8")) as CellFile;
        if (file.ports) taken.add(file.ports.from);
      } catch {
        // not a staged cell
      }
    }
  }
  const hash = createHash("sha256").update(`${workRoot}\u0000${cellId}`).digest().readUInt32BE(0);
  for (let i = 0; i < PORT_BLOCKS; i++) {
    const from = PORT_BASE + ((hash + i) % PORT_BLOCKS) * PORT_BLOCK;
    if (!taken.has(from)) return { from, to: from + PORT_BLOCK - 1 };
  }
  throw new Error(`No free port block under ${workRoot}`);
}

function emitter(cell: ExperimentCell, onEvent?: (ev: LiveRunEvent) => void) {
  return (level: LiveRunEvent["level"], stage: string, message: string) =>
    onEvent?.({
      runId: cell.matrixId,
      kind: "eval",
      timestamp: new Date().toISOString(),
      level,
      stage,
      targetId: cell.id,
      message,
    });
}

/**
 * Creates the cell's workspace from the task starter and writes the brief.
 *
 * The workspace gets a private copy of its dependencies (an agent that
 * installs a package must not change what the next cell sees) and its own
 * `cf` is wrapped so every invocation is recorded and cannot reach a
 * Cloudflare account, whatever environment the agent runs it from.
 */
export function stageCell(cell: ExperimentCell, options: CellRunOptions): StagedCell {
  const spec = getEvalTaskById(cell.taskId);
  const mod = getTaskModule(cell.taskId);
  const harness = getHarnessSpec(cell.harness);
  if (!spec || !mod) throw new Error(`Unknown eval task: ${cell.taskId}`);
  if (!harness) throw new Error(`Unknown harness: ${cell.harness}`);

  const paths = cellPaths(options.workRoot, cell.id);
  if (existsSync(paths.root)) {
    throw new Error(`Cell ${cell.id} is already staged at ${paths.root}`);
  }
  mkdirSync(paths.root, { recursive: true });
  cpSync(mod.starterDir, paths.workspace, { recursive: true });
  (options.installDeps ?? ((dir) => ensureWorkspaceDependencies(dir, { privateCopy: true })))(
    paths.workspace,
  );
  // A session the harness does not start runs in the operator's environment, where every dev server on the machine
  // shares one registry of Worker names. Each workspace gets its own, through the two commands that start a server.
  const cliRecorded = installRecorderWrapper(paths.workspace, {
    logFile: paths.cliLog,
    offline: true,
    ownDevRegistry: true,
  });
  installDevRegistryWrapper(paths.workspace);

  // A harness with its own skills mechanism receives the bundles through its
  // adapter. One without gets them as files beside the workspace and an index
  // in the brief.
  const bundles = resolveSkillsVariant(cell.skills, options.skillsOptions);
  const ports = reservePorts(options.workRoot, cell.id);
  let brief = buildTaskBrief(spec, { ports });
  if (bundles.length > 0 && harness.skillsDelivery === "context-file") {
    const installed = bundles.map((bundle) => {
      const dir = join(paths.skills, bundle.source.id);
      installSkillsDirectory(bundle, dir);
      return { bundle, dir };
    });
    brief = `${brief}\n${renderSkillsIndex(installed)}`;
  }
  writeFileSync(paths.briefFile, brief);

  const staged: StagedCell = {
    cell,
    paths,
    brief,
    stagedAt: new Date().toISOString(),
    cliRecorded,
    skillBundles: bundles.map((b) => ({ id: b.source.id, ref: b.ref, verified: b.verified })),
    ports,
  };
  const file: CellFile = {
    cell,
    stagedAt: staged.stagedAt,
    cliRecorded,
    skillBundles: staged.skillBundles,
    ports,
  };
  writeFileSync(paths.cellFile, JSON.stringify(file, null, 2));
  return staged;
}

/** Reloads a staged cell from its directory. */
export function loadStagedCell(cellDir: string): StagedCell {
  const paths = cellPaths(join(cellDir, ".."), basename(cellDir));
  if (!existsSync(paths.cellFile)) throw new Error(`${cellDir} is not a staged cell (no cell.json)`);
  const file = JSON.parse(readFileSync(paths.cellFile, "utf8")) as CellFile;
  return {
    cell: file.cell,
    paths,
    brief: readFileSync(paths.briefFile, "utf8"),
    stagedAt: file.stagedAt,
    cliRecorded: file.cliRecorded,
    skillBundles: file.skillBundles,
    ports: file.ports,
  };
}

const NOT_SOURCE = new Set(["node_modules", ".cloudflare", "dist", ".git", ".vite", ".wrangler"]);

// Latency is part of the score, so two apps are never graded at the same time
// in one process, however many agent sessions run concurrently.
let gradeQueue: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = gradeQueue.then(fn, fn);
  gradeQueue = run.catch(() => undefined);
  return run;
}

export interface GradeInput {
  agent: AgentTelemetry | null;
  /** What the session asked the network for, when it was confined. */
  egress?: EgressRecord;
  /** When the agent session began; ties CLI invocations to the session clock. */
  sessionStartedAt?: string;
  valid?: boolean;
  invalidReasons?: string[];
  /** The container the session ran in, when the cell is being graded again outside it. */
  container?: ContainerProvenance;
}

/**
 * A hash of a project's source: every file by path and content, leaving out
 * what grading leaves out (installed packages, build output, local state).
 */
export function hashSource(dir: string): string {
  const hash = createHash("sha256");
  const walk = (at: string) => {
    const entries = readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const name of entries) {
      if (NOT_SOURCE.has(name.name)) continue;
      const path = join(at, name.name);
      if (name.isDirectory()) walk(path);
      else if (name.isFile()) {
        hash.update(relative(dir, path));
        hash.update("\0");
        hash.update(readFileSync(path));
        hash.update("\0");
      }
    }
  };
  walk(dir);
  return hash.digest("hex").slice(0, 16);
}

/** What grades a task (`referenceFingerprint`), or nothing for a task this build of the harness has no grader for. */
export function graderOf(taskId: string): string | undefined {
  try {
    return referenceFingerprint(taskId);
  } catch {
    return undefined;
  }
}

function readResult(file: string): CellResult | null {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as CellResult;
  } catch {
    return null;
  }
}

/**
 * Grades what the agent left in the cell's workspace and writes result.json.
 *
 * Grading never touches the workspace. It copies the project's source into a
 * scratch directory, installs dependencies from its manifest, builds and serves
 * that. So the result does not depend on build output, local state or installed
 * packages the agent happened to leave behind, the workspace stays exactly as
 * the agent left it, and a cell can be graded again at any time.
 *
 * A cell that already has a result keeps it: the file moves to `gradings/`
 * whole, and what it found travels in the new result's `earlier`. The result
 * says what graded it and what source it graded, so two gradings can be seen
 * to be like for like or not.
 */
export async function gradeCell(
  staged: StagedCell,
  input: GradeInput,
  options: CellRunOptions,
): Promise<CellResult> {
  const { cell, paths } = staged;
  const emit = emitter(cell, options.onEvent);
  const evaluate = options.evaluate ?? evaluateTask;

  let source: string | undefined;
  const result = await exclusive(async (): Promise<EvalTaskResult> => {
    rmSync(paths.gradeDir, { recursive: true, force: true });
    cpSync(paths.workspace, paths.gradeDir, {
      recursive: true,
      filter: (src) => !NOT_SOURCE.has(basename(src)),
    });
    source = hashSource(paths.gradeDir);
    emit("info", "grade", `Grading a clean copy of ${paths.workspace}`);
    try {
      return await evaluate(cell.taskId, {
        runId: cell.matrixId,
        agent: { provider: "cli", model: cell.model, workspaceOverrideDir: paths.gradeDir },
        session: {
          cliLogFile: paths.cliLog,
          startedAt: input.sessionStartedAt ?? staged.stagedAt,
          turns: input.agent?.turns,
          durationMs: input.agent?.wallMs,
        },
        onEvent: options.onEvent,
      });
    } finally {
      if (!options.keepGradeDir) rmSync(paths.gradeDir, { recursive: true, force: true });
    }
  });

  // Read after grading: the grading took minutes, and the file is the record.
  const before = readResult(paths.resultFile);
  const grader = graderOf(cell.taskId);
  const cellResult: CellResult = {
    cell,
    result: { ...result, id: `${cell.matrixId}:${cell.id}` },
    agent: input.agent,
    startedAt: input.sessionStartedAt ?? staged.stagedAt,
    finishedAt: new Date().toISOString(),
    ...(input.valid === false
      ? { valid: false, invalidReasons: input.invalidReasons ?? [] }
      : { valid: true }),
    artifactsDir: paths.root,
    ...(input.container ? { container: input.container } : {}),
    ...(input.egress ? { egress: input.egress } : {}),
    ...(grader ? { grader } : {}),
    ...(source ? { source } : {}),
    ...(before ? { earlier: gradingsOf(before) } : {}),
  };
  if (before) {
    // Numbered by which grading it was. A file already there is that grading, kept by a run that stopped before it wrote the next.
    mkdirSync(paths.gradingsDir, { recursive: true });
    const kept = join(paths.gradingsDir, `${gradingsOf(before).length}.json`);
    if (!existsSync(kept)) copyFileSync(paths.resultFile, kept);
  }
  writeFileSync(paths.resultFile, JSON.stringify(cellResult, null, 2));
  return cellResult;
}

/**
 * Grades a graded cell again, as the session left it.
 *
 * What the session did is taken from the result already there (how long it
 * ran, what it cost, whether it ran under its assigned conditions); only the
 * grading is new. The earlier result is kept, see `gradeCell`.
 */
export async function regradeCell(cellDir: string, options: CellRunOptions): Promise<CellResult> {
  const staged = loadStagedCell(cellDir);
  const before = readResult(staged.paths.resultFile);
  if (!before) throw new Error(`${cellDir} has no result.json: there is nothing to grade again.`);
  return gradeCell(
    staged,
    {
      agent: before.agent,
      sessionStartedAt: before.startedAt,
      valid: before.valid !== false,
      invalidReasons: before.invalidReasons,
      ...(before.egress ? { egress: before.egress } : {}),
      ...(before.container ? { container: before.container } : {}),
    },
    options,
  );
}

/** Which graded cells `planRegrade` picks. */
export interface RegradeSelection {
  /**
   * `stale` (the default): cells whose latest grading was not by the grader
   * this build of the harness has for their task. `all`: every graded cell.
   */
  which?: "stale" | "all";
  /** Only cells whose latest grading passed, or did not. */
  only?: "passed" | "not-passed";
  /** Only cells whose id contains one of these. */
  matching?: string[];
  /** For `all`: only cells with fewer than this many gradings by the current grader. */
  until?: number;
}

export interface RegradeCandidate {
  cellDir: string;
  result: CellResult;
  /** The grader this build has for the cell's task. */
  grader: string | undefined;
  /** Gradings the cell already has from that grader. */
  byCurrent: number;
  /** How long its last grading took. */
  lastGradeMs: number;
}

/** The graded, staged cells under a work root that a selection picks, in directory order. */
export function planRegrade(workRoot: string, selection: RegradeSelection = {}): RegradeCandidate[] {
  if (!existsSync(workRoot)) return [];
  const graders = new Map<string, string | undefined>();
  const out: RegradeCandidate[] = [];
  for (const name of readdirSync(workRoot).sort()) {
    const paths = cellPaths(workRoot, name);
    const result = readResult(paths.resultFile);
    // A cell with no staged workspace (a reference run) has nothing to grade again.
    if (!result || !existsSync(paths.cellFile)) continue;
    const taskId = result.cell.taskId;
    if (!graders.has(taskId)) graders.set(taskId, graderOf(taskId));
    const grader = graders.get(taskId);
    const byCurrent = grader ? gradingsOf(result).filter((g) => g.grader === grader).length : 0;
    if (selection.matching?.length && !selection.matching.some((m) => name.includes(m))) continue;
    if (selection.only === "passed" && result.result.status !== "passed") continue;
    if (selection.only === "not-passed" && result.result.status === "passed") continue;
    if ((selection.which ?? "stale") === "stale") {
      if (grader !== undefined && gradingOf(result).grader === grader) continue;
    } else if (selection.until !== undefined && byCurrent >= selection.until) continue;
    out.push({ cellDir: paths.root, result, grader, byCurrent, lastGradeMs: result.result.evalDurationMs ?? 0 });
  }
  return out;
}

/** Why a session's result must not count for its variant, if any reason exists. */
export function sessionInvalidReasons(session: HarnessSessionResult): string[] {
  const reasons = [...session.audit.problems];
  if (!session.audit.audited) {
    reasons.push("The session reported no start event, so its skills arm could not be verified.");
  }
  // A session that never reached the model says nothing about the model.
  if (session.telemetry.exit === "error" && session.telemetry.turns === 0) {
    reasons.push(
      `The session produced no model turn (${session.telemetry.errorMessage ?? "no error message"}).`,
    );
  }
  return reasons;
}

/** Grades a handoff cell once its driver has written `handoff.json` (or passes the report directly). */
export async function gradeHandoffCell(
  cellDir: string,
  options: CellRunOptions,
  report?: HandoffReport,
): Promise<CellResult> {
  const staged = loadStagedCell(cellDir);
  let handoff = report;
  if (!handoff) {
    if (!existsSync(staged.paths.handoffFile)) {
      throw new Error(
        `${staged.paths.handoffFile} is missing: the driver must report at least { "wallMs": <n> }.`,
      );
    }
    handoff = JSON.parse(readFileSync(staged.paths.handoffFile, "utf8")) as HandoffReport;
  } else {
    writeFileSync(staged.paths.handoffFile, JSON.stringify(handoff, null, 2));
  }
  if (!(handoff.wallMs >= 0)) throw new Error("The handoff report needs a wallMs.");
  const agent = telemetryFromHandoff(handoff, resolveModel(staged.cell.model).pricing);
  return gradeCell(staged, { agent }, options);
}

function vendorProvider(model: string): AgentProvider {
  const vendor = resolveModel(model).vendor;
  return vendor === "anthropic" || vendor === "openai" || vendor === "google"
    ? vendor
    : "openrouter";
}

export type CellOutcome =
  | { kind: "graded"; result: CellResult }
  /** A handoff cell: staged and waiting for its driver. */
  | { kind: "staged"; staged: StagedCell };

/**
 * Runs one cell as far as this process can take it: reference and CLI cells
 * end graded, handoff cells end staged.
 *
 * Throws only for infrastructure failures (harness not installed, staging
 * failed). An agent that crashes, times out or builds nothing is a graded
 * result, not an error.
 */
export async function runCell(cell: ExperimentCell, options: CellRunOptions): Promise<CellOutcome> {
  const harness = getHarnessSpec(cell.harness);
  if (!harness) throw new Error(`Unknown harness: ${cell.harness}`);
  const emit = emitter(cell, options.onEvent);
  const evaluate = options.evaluate ?? evaluateTask;
  const paths = cellPaths(options.workRoot, cell.id);

  // Said before anything is staged: a run that asks for confinement and
  // cannot have it is not run at all.
  if (options.egress?.mode === "allowlist") {
    if (harness.kind === "api-loop") {
      throw new Error(
        `An egress allowlist cannot confine ${cell.harness}: it runs inside the runner's own process, and the packet filter is written for a separate session user.`,
      );
    }
    if (harness.kind === "cli" && !options.runAs) {
      throw new Error(
        "An egress allowlist needs the session to run as its own user inside a cell container (matrix run --container): the packet filter that enforces it is per user.",
      );
    }
  }

  if (harness.kind === "reference" || harness.kind === "api-loop") {
    const startedAt = new Date().toISOString();
    const result = await exclusive(() =>
      evaluate(cell.taskId, {
        runId: cell.matrixId,
        agent:
          harness.kind === "reference"
            ? { provider: "reference", model: cell.model }
            : {
                provider: vendorProvider(cell.model),
                model: cell.model,
                timeoutMs: cell.budget.maxWallMs,
                maxTurns: cell.budget.maxTurns,
              },
        onEvent: options.onEvent,
      }),
    );
    const agent: AgentTelemetry | null =
      harness.kind === "reference"
        ? null
        : {
            exit: result.status === "error" ? "error" : "completed",
            wallMs: result.agentDurationMs ?? 0,
            turns: result.agentTurns ?? 0,
            toolCalls: 0,
            toolCallsByName: {},
            tokens: null,
            costUsd: null,
            costSource: "none",
            skillsInvoked: [],
            errorMessage: result.errorMessage,
          };
    const cellResult: CellResult = {
      cell,
      result: { ...result, id: `${cell.matrixId}:${cell.id}` },
      agent,
      startedAt,
      finishedAt: new Date().toISOString(),
      valid: true,
      artifactsDir: paths.root,
    };
    mkdirSync(paths.root, { recursive: true });
    writeFileSync(paths.resultFile, JSON.stringify(cellResult, null, 2));
    return { kind: "graded", result: cellResult };
  }

  emit("info", "stage", `Staging ${cell.id}`);
  const staged = stageCell(cell, options);
  if (harness.kind === "handoff") return { kind: "staged", staged };

  // Confinement comes before the session exists, and a failure to confine
  // stops the cell: it is never run open under a result that says otherwise.
  let confined: ConfinedSession | null = null;
  const adapter = getHarnessAdapter(cell.harness);
  if (options.egress?.mode === "allowlist" && options.runAs) {
    if (!adapter) throw new Error(`No CLI adapter for harness "${cell.harness}"`);
    const policy = sessionEgressPolicy(adapter.endpoints, { ...process.env, ...(options.sessionEnv ?? {}) }, options.egress.allow);
    confined = await (options.confine ?? confineSession)({ policy, user: options.runAs, logFile: paths.egressLog });
    emit("info", "agent", `Network confined to ${policy.allow.join(", ")}`);
  }

  const sessionStartedAt = new Date().toISOString();
  emit("info", "agent", `Running ${cell.harness} (${cell.model}, skills=${cell.skills})`);
  let egress: EgressRecord | undefined;
  const session = await runHarnessSession({
    harness: cell.harness,
    model: cell.model,
    skills: cell.skills,
    workspaceDir: paths.workspace,
    sessionDir: paths.session,
    prompt: staged.brief,
    budget: cell.budget,
    env: {
      ...recorderEnv({
        logFile: paths.cliLog,
        offline: true,
        // Another user cannot read the harness's files, the recorder included.
        ...(options.runAs ? { recorderPath: placeRecorder(paths.session) } : {}),
      }),
      ...(options.sessionEnv ?? {}),
      // Last, so nothing above can point the session away from the proxy.
      ...(confined?.env ?? {}),
    },
    skillsOptions: options.skillsOptions,
    isolation: options.isolation,
    bin: options.bins?.[cell.harness],
    graceMs: options.graceMs,
    runAs: options.runAs,
    ...(confined ? { webTools: "off" as const } : {}),
  }).finally(async () => {
    if (confined) egress = await confined.finish();
  });
  for (const w of session.warnings) emit("warn", "agent", w);
  if (egress) {
    const refused = egress.refused.reduce((n, r) => n + r.requests, 0);
    emit(refused > 0 ? "warn" : "info", "agent", `Network: ${describeEgress(egress)}`);
  }
  emit(
    session.telemetry.exit === "completed" ? "info" : "warn",
    "agent",
    `Session ${session.telemetry.exit}: ${session.telemetry.turns} turns, ${Math.round(session.telemetry.wallMs / 1000)}s`,
  );

  const invalidReasons = sessionInvalidReasons(session);
  if (confined && adapter) {
    // The web tools were turned off by a flag. A call to one anyway means the
    // flag did not do what this run depends on.
    const used = adapter.webToolNames.filter((name) => (session.telemetry.toolCallsByName[name] ?? 0) > 0);
    if (used.length > 0) {
      invalidReasons.push(`The session called a web tool (${used.join(", ")}) in a run that had them turned off.`);
    }
  }
  const result = await gradeCell(
    staged,
    {
      agent: session.telemetry,
      ...(egress ? { egress } : {}),
      sessionStartedAt,
      valid: invalidReasons.length === 0,
      invalidReasons,
    },
    options,
  );
  return { kind: "graded", result };
}

export interface MatrixRunOptions extends CellRunOptions {
  /** Agent sessions to run at once. Grading is always one at a time. */
  concurrency?: number;
  /** Stop starting new cells after this many have been graded in this invocation. */
  limit?: number;
  onCell?: (outcome: CellOutcome | { kind: "failed"; cell: ExperimentCell; error: string }) => void;
  /**
   * How one cell is run. Defaults to `runCell` in this process; the container
   * runner replaces it with one that runs the cell in its own container.
   */
  runCell?: (cell: ExperimentCell, options: CellRunOptions) => Promise<CellOutcome>;
}

export interface MatrixRunSummary {
  results: CellResult[];
  /** Handoff cells waiting for a driver. */
  staged: StagedCell[];
  /** Cells that could not be run. They are not results and are retried on the next run. */
  failed: Array<{ cell: ExperimentCell; error: string }>;
  /** Cells whose result already existed. */
  resumed: number;
  /** Cells not started because of `limit`. */
  remaining: number;
}

/**
 * Runs a plan's cells in plan order (the plan is already block-randomized).
 *
 * Resumable: a cell with a result.json is reused, a staged handoff cell is left
 * for its driver, and a half-run CLI cell is discarded and run again.
 */
export async function runMatrix(
  cells: ExperimentCell[],
  options: MatrixRunOptions,
): Promise<MatrixRunSummary> {
  const summary: MatrixRunSummary = { results: [], staged: [], failed: [], resumed: 0, remaining: 0 };
  const todo: ExperimentCell[] = [];

  for (const cell of cells) {
    const paths = cellPaths(options.workRoot, cell.id);
    if (existsSync(paths.resultFile)) {
      summary.results.push(JSON.parse(readFileSync(paths.resultFile, "utf8")) as CellResult);
      summary.resumed++;
      continue;
    }
    if (existsSync(paths.root)) {
      if (getHarnessSpec(cell.harness)?.kind === "handoff" && existsSync(paths.cellFile)) {
        summary.staged.push(loadStagedCell(paths.root));
        continue;
      }
      rmSync(paths.root, { recursive: true, force: true });
    }
    todo.push(cell);
  }

  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  let started = 0;
  let next = 0;
  const worker = async () => {
    while (next < todo.length && started < limit) {
      const cell = todo[next++];
      started++;
      try {
        const outcome = await (options.runCell ?? runCell)(cell, options);
        if (outcome.kind === "graded") summary.results.push(outcome.result);
        else summary.staged.push(outcome.staged);
        options.onCell?.(outcome);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        summary.failed.push({ cell, error });
        options.onCell?.({ kind: "failed", cell, error });
      }
    }
  };
  const width = Math.max(1, Math.floor(options.concurrency ?? 1));
  await Promise.all(Array.from({ length: Math.min(width, Math.max(1, todo.length)) }, worker));
  summary.remaining = todo.length - started;
  return summary;
}

/** Directory names that are never part of an exported cell. */
const NOT_EXPORTED = new Set(["node_modules", ".git"]);

/**
 * Copies a cell's directory to another place, leaving out what can be
 * recreated: installed dependencies and the grading scratch copy. This is
 * what a container hands back to the host, so a cell that ran on Linux does
 * not leave Linux binaries (or a few hundred megabytes) in the host's work
 * root, and the host can still grade it again from source.
 */
export function exportCell(cellRoot: string, targetDir: string): number {
  if (!existsSync(cellRoot)) return 0;
  const gradeDir = join(cellRoot, "grade");
  let files = 0;
  mkdirSync(targetDir, { recursive: true });
  cpSync(cellRoot, targetDir, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => {
      if (src === gradeDir || NOT_EXPORTED.has(basename(src))) return false;
      files++;
      return true;
    },
  });
  return files;
}

/** Reads every graded cell under a work root, in directory order. */
export function collectCellResults(workRoot: string): CellResult[] {
  if (!existsSync(workRoot)) return [];
  const results: CellResult[] = [];
  for (const name of readdirSync(workRoot).sort()) {
    const file = join(workRoot, name, "result.json");
    if (existsSync(file)) results.push(JSON.parse(readFileSync(file, "utf8")) as CellResult);
  }
  return results;
}
