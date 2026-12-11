import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  constants as fsConstants,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  analyzeCliUsage,
  computeFrontierScore,
  estimateCostPer1MOps,
  budgetCheck,
  limitsCheck,
  peakCheck,
  peakUnplaced,
  describeCron,
  describeDesign,
  durableObjectClassChanges,
  emptyCronRecord,
  evaluateEfficiency,
  fingerprintDesign,
  phaseMonthlyUsage,
  priceMonthlyUsage,
  primaryPhase,
  baseTasks,
  getEvalTaskById,
  gradedTaskId,
  isRequiredCheck,
  REFERENCE_BASELINES,
  STANDING_PHASE_ID,
  describeStanding,
  resourceIdentity,
  runEvalWithRetries,
  type BuiltConfig,
  type CheckResult,
  type CronRecord,
  type EfficiencyResult,
  type EvalRunSummary,
  type CliUsabilityReport,
  type EvalTaskResult,
  type EvalTaskSpec,
  type LiveRunEvent,
  type MeasuredUsage,
  type ResourceMetrics,
} from "@flare-bench/core";
import { runAgentOnWorkspace } from "./agent-runner.ts";
import { DEV_REGISTRY_CHOSEN, readCliLog, recorderEnv } from "./cli-recorder/index.ts";
import {
  computeLatencyHistogram,
  inspectMiniflareState,
  readProcessGroupCpuMs,
  resolveCfBin,
} from "./metrics.ts";
import { hostSandboxEnv } from "./sandbox.ts";
import { auditTaskArchitecture, builtBundleText } from "./static-audit.ts";
import { collectUsage, createPhaseMeter, LocalExplorer } from "./usage-meter.ts";
import { getTaskModule } from "./tasks/registry.ts";
import { buildConfigContext, readBuiltConfig } from "./config-eval.ts";
import { ContractObserver } from "./contract-observer.ts";
import { explorerDispatch, scheduledTriggers, startCronClock, type CronClock } from "./cron-clock.ts";
import { signalTree, strays } from "./process-tree.ts";
import type {
  EvaluateAllOptions,
  EvaluateTaskOptions,
  GraderResult,
  RestartContext,
  TaskGraderModule,
} from "./types.ts";

async function findFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => res(port));
      } else {
        rej(new Error("Could not acquire ephemeral port"));
      }
    });
  });
}

function findRepoRoot(start = import.meta.dirname): string {
  let cur = resolve(start);
  while (true) {
    if (existsSync(join(cur, "pnpm-workspace.yaml"))) return cur;
    const parent = resolve(cur, "..");
    if (parent === cur) return process.cwd();
    cur = parent;
  }
}

/**
 * The install cache key of a project: its declared dependencies and nothing
 * else. Projects that declare the same packages share one installed tree.
 */
export function depsFingerprint(pkg: {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        d: pkg.dependencies ?? {},
        dd: pkg.devDependencies ?? {},
      }),
    )
    .digest("hex")
    .slice(0, 12);
}

export interface WorkspaceDepsOptions {
  /**
   * Give the workspace its own copy of node_modules instead of a link to the
   * shared cache. Required whenever something may write there: an agent that
   * installs a package, or the CLI recorder wrapper. Copies are copy-on-write
   * clones where the filesystem supports them (APFS, Btrfs, XFS).
   */
  privateCopy?: boolean;
}

/**
 * Makes `projectDir/node_modules` available from a cache keyed by the
 * project's declared dependencies, installing into the cache on first use.
 */
export function ensureWorkspaceDependencies(
  projectDir: string,
  options: WorkspaceDepsOptions = {},
): void {
  if (existsSync(join(projectDir, "node_modules", ".bin", "cf"))) return;
  const pkgPath = join(projectDir, "package.json");
  if (!existsSync(pkgPath)) return;

  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const depFingerprint = depsFingerprint(pkg);

  const repoRoot = findRepoRoot();
  const cacheDir = join(
    repoRoot,
    ".flare-bench-work",
    "task-deps-cache",
    depFingerprint,
  );
  const cachedNm = join(cacheDir, "node_modules");

  if (!existsSync(join(cachedNm, ".bin", "cf"))) {
    mkdirSync(cacheDir, { recursive: true });
    cpSync(pkgPath, join(cacheDir, "package.json"));
    const install = spawnSync(
      "npm",
      ["install", "--no-audit", "--no-fund", "--prefer-offline"],
      {
        cwd: cacheDir,
        encoding: "utf8",
        env: hostSandboxEnv(),
        timeout: 180_000,
      },
    );
    if (install.status !== 0) {
      // Fall back to direct install inside projectDir so npm reports full error cleanly
      const direct = spawnSync("npm", ["install", "--no-audit", "--no-fund"], {
        cwd: projectDir,
        encoding: "utf8",
        env: hostSandboxEnv(),
        timeout: 180_000,
      });
      if (direct.status !== 0) {
        throw new Error(
          `npm install failed: ${(direct.stderr || direct.stdout).slice(-1200)}`,
        );
      }
      return;
    }
  }

  const target = join(projectDir, "node_modules");
  if (options.privateCopy) {
    cpSync(cachedNm, target, {
      recursive: true,
      verbatimSymlinks: true,
      mode: fsConstants.COPYFILE_FICLONE,
    });
  } else {
    symlinkSync(cachedNm, target, "dir");
  }
}

/** The clock of each server this process is running, by the server's pid. */
const cronClocks = new Map<number, CronClock>();

/** A stopped server's triggers stop with it. */
function stopCronClock(pid: number): void {
  const clock = cronClocks.get(pid);
  if (!clock) return;
  cronClocks.delete(pid);
  void clock.stop();
}

/** Asks a server and everything under it to stop, and ends whatever is left 800 ms later. */
function killProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  stopCronClock(pid);
  // Found now: once the server has gone, what it started cannot be found by it.
  const outside = strays(pid);
  signalTree(pid, "SIGTERM", outside);
  setTimeout(() => signalTree(pid, "SIGKILL", outside), 800);
}

/** Ends a server and everything under it at once, with a signal nothing can handle or delay. */
function killProcessGroupNow(pid: number | undefined): void {
  if (!pid) return;
  stopCronClock(pid);
  signalTree(pid, "SIGKILL");
}

/** Removes a directory the grade made. A grade that has its result does not fail because something was still writing there. */
function removeQuietly(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Left behind: the result matters more than the directory.
  }
}

export const BUILT_OUTPUT_CHECK_ID = "built-output-starts";

/**
 * The reason in what a server that stopped by itself printed: the runtime's
 * own complaint when it made one, and otherwise the end of the output.
 *
 * The runtime says what it refused in a line of its own ("service
 * core:user:<name>: Uncaught TypeError: ..."), and the tool follows it with
 * forty lines of its own stack. The line is what a reader needs, and the end
 * of the output, which is what used to be kept, is the stack.
 */
export function whyServerStopped(output: string): string {
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const runtime = lines.find((l) => /^service [^ ]+: /.test(l)) ?? lines.find((l) => /^Uncaught \w*Error/.test(l));
  if (runtime) return `the runtime refused it: ${runtime.replace(/^service [^ ]+: /, "")}`;
  return output.slice(-1500);
}

/**
 * How the app under test is served for grading.
 * - `built-output`: `vite preview` runs the Build Output that `cf build`
 *   produced — the code that would deploy — in workerd.
 * - `dev-server`: `cf dev`, the fallback when the project cannot be previewed.
 */
export type ServeMode = "built-output" | "dev-server";

/**
 * A registry of its own for one served instance.
 *
 * The local runtime keeps a registry of which running instance owns each
 * Worker name, shared by every instance that uses the same configuration
 * directory, and its explorer sends a scheduled invocation to the owner. An
 * instance that is killed does not take itself out, and stays the owner
 * until it has missed its heartbeat for 90 seconds. The harness kills
 * instances and starts the same Worker again at once, so for those 90
 * seconds a trigger fired at the new instance was forwarded to the dead one
 * and answered 502, `The owner of Worker "<name>" is unavailable.`
 *
 * With a registry no other instance has ever written to, the instance asked
 * is the owner.
 */
function ownDevRegistry(env: Record<string, string>, port: number): string {
  const dir = join(env.XDG_CONFIG_HOME ?? tmpdir(), "flare-bench-dev-registry", `${port}-${Date.now().toString(36)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function startLocalServer(
  mode: ServeMode,
  projectDir: string,
  port: number,
  onLog: (line: string) => void,
  env: Record<string, string> = hostSandboxEnv(),
  /** Where the count of cron fires is kept, when the caller reports it. */
  cron?: CronRecord,
): Promise<{ baseUrl: string; pid: number }> {
  const label = mode === "built-output" ? "vite preview" : "cf dev";
  const [bin, args] =
    mode === "built-output"
      ? [
          join(projectDir, "node_modules", ".bin", "vite"),
          ["preview", "--port", String(port), "--host", "127.0.0.1", "--strictPort"],
        ]
      : [resolveCfBin(projectDir), ["dev", "--port", String(port), "--host", "127.0.0.1"]];

  // Loopback only: this serves code the benchmark did not write, for a few
  // seconds, to the grader alone.
  const child = spawn(bin, args, {
    cwd: projectDir,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    // Marked as chosen, so a workspace whose commands were wrapped to use a registry of its own does not move this one.
    env: { ...env, CLOUDFLARE_DEV_REGISTRY_PATH: ownDevRegistry(env, port), [DEV_REGISTRY_CHOSEN]: "set" },
  });

  let detectedUrl: string | null = null;
  let logs = "";

  const scan = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    logs += text;
    if (logs.length > 20_000) logs = logs.slice(-20_000);
    const m = text.match(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/i);
    if (m) {
      detectedUrl = `http://127.0.0.1:${m[1]}`;
    }
    for (const line of text.split("\n")) {
      if (line.trim()) onLog(line.trim());
    }
  };

  child.stdout?.on("data", scan);
  child.stderr?.on("data", scan);

  const deadline = Date.now() + 45_000;
  let exitedEarly = false;
  let exitCode: number | null = null;
  child.once("exit", (code) => {
    exitedEarly = true;
    exitCode = code;
  });

  while (Date.now() < deadline) {
    if (exitedEarly) {
      throw new Error(`${label} exited early (${exitCode}): ${whyServerStopped(logs)}`);
    }
    const candidate = detectedUrl ?? `http://127.0.0.1:${port}`;
    try {
      const res = await fetch(`${candidate}/_health`, {
        signal: AbortSignal.timeout(1200),
      });
      if (res.status < 500) {
        // From here the build is serving, and its cron triggers fire on the minute as they would deployed.
        const built = readBuiltConfig(projectDir);
        const triggers = built ? scheduledTriggers(built) : [];
        if (triggers.length > 0) {
          cronClocks.set(
            child.pid!,
            startCronClock({ triggers, dispatch: explorerDispatch(candidate), record: cron, onLog: (line) => onLog(`[cron] ${line}`) }),
          );
        }
        return { baseUrl: candidate, pid: child.pid! };
      }
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  killProcessGroup(child.pid);
  throw new Error(`Timed out waiting for ${label} on port ${port}: ${logs.slice(-1500)}`);
}

/**
 * Copies a stopped app's local state to where another will be served,
 * without the runtime's record of what the first one did (its spans and
 * logs, which the runtime keeps in the same directory).
 *
 * The record is left behind and not cleared afterwards, because a clear
 * cannot be timed. The harness learns that an app is serving from a request
 * the app answers, and an app may start work on that request. A clear sent
 * the moment the answer arrives takes effect only after the spans already
 * on their way have been written: measured on an app that begins moving
 * 11,000 accounts on its first request, it removed half of what the move
 * recorded in one run and all of it in another. Starting from no record
 * keeps everything from the first request on.
 */
export function copyStateWithoutRecord(from: string, to: string): void {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(join(to, ".."), { recursive: true });
  const record = join(from, "v3", "observability");
  cpSync(from, to, { recursive: true, filter: (source) => source !== record });
}

/**
 * Runs the app that is live before the candidate is deployed, lets the task
 * put data in through its API, stops it, and leaves its local state where
 * the candidate will be served: `persistDir`. Whatever was there (a
 * session's own test data) is replaced, because a deploy finds production's
 * data and nothing else.
 *
 * A predecessor that does not build, serve or load is the benchmark's
 * failure and throws: nothing about the candidate has been learned.
 *
 * With `keep`, the built predecessor is left in place for a rollback stage
 * to serve again, and the caller removes it.
 */
async function loadPredecessor(
  predecessor: NonNullable<TaskGraderModule["predecessor"]>,
  into: { workDir: string; persistDir: string },
  spec: EvalTaskSpec,
  env: Record<string, string>,
  emit: (level: LiveRunEvent["level"], stage: string, message: string) => void,
  keep = false,
): Promise<{ inherited: unknown; dir: string; built: BuiltConfig | null }> {
  const dir = `${into.workDir}.predecessor`;
  let loaded = false;
  rmSync(dir, { recursive: true, force: true });
  const skip = (source: string) => !/(^|\/)(node_modules|\.cloudflare|dist)(\/|$)/.test(source);
  cpSync(predecessor.dir, dir, { recursive: true, filter: skip });
  let pid: number | undefined;
  try {
    ensureWorkspaceDependencies(dir);
    emit("info", "predecessor", "Building the app that is live today...");
    const build = spawnSync(resolveCfBin(dir), ["build"], { cwd: dir, encoding: "utf8", env, timeout: 180_000 });
    if (build.status !== 0) {
      throw new Error(`the predecessor did not build: ${(build.stderr || build.stdout || "").slice(-600)}`);
    }
    const port = await findFreePort();
    const server = await startLocalServer("built-output", dir, port, (line) => emit("info", "workerd:predecessor", line), env);
    pid = server.pid;
    emit("info", "predecessor", `Loading it with the data the candidate will find (port ${port})...`);
    const inherited = await predecessor.load({
      baseUrl: server.baseUrl,
      projectDir: dir,
      persistDir: join(dir, ".cloudflare", "state"),
      spec,
      emit: (level, message) => emit(level, "predecessor", message),
    });
    // Stopped the way a deploy replaces a version: asked to, and given time to write.
    killProcessGroup(pid);
    pid = undefined;
    await new Promise((r) => setTimeout(r, 1500));
    const state = join(dir, ".cloudflare", "state");
    if (!existsSync(state)) throw new Error("the predecessor left no local state");
    copyStateWithoutRecord(state, into.persistDir);
    loaded = true;
    return { inherited, dir, built: readBuiltConfig(dir) };
  } finally {
    killProcessGroup(pid);
    if (!keep || !loaded) rmSync(dir, { recursive: true, force: true });
  }
}

export async function evaluateTask(
  taskId: string,
  options: EvaluateTaskOptions,
): Promise<EvalTaskResult> {
  const spec = getEvalTaskById(taskId);
  if (!spec) throw new Error(`Unknown eval task: ${taskId}`);
  const taskModule = getTaskModule(taskId);
  if (!taskModule) throw new Error(`No grader module registered for: ${taskId}`);

  const runId = options.runId ?? `eval-${Date.now()}`;
  const startMs = Date.now();
  const emit = (
    level: LiveRunEvent["level"],
    stage: string,
    message: string,
    data?: Record<string, unknown>,
  ) => {
    options.onEvent?.({
      runId,
      kind: "eval",
      timestamp: new Date().toISOString(),
      level,
      stage,
      targetId: taskId,
      message,
      data,
    });
  };

  const workDir =
    options.agent.workspaceOverrideDir ??
    join(
      tmpdir(),
      `flare-bench-eval-${taskId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
  const persistDir = join(workDir, ".cloudflare", "state");

  // Session telemetry lives beside the workspace, not in it, so the agent
  // neither sees it nor ships it as part of its solution.
  const telemetryDir = `${workDir}.telemetry`;
  const cliLogFile = join(telemetryDir, "cli.jsonl");
  // Everything run against the workspace — the agent's commands, the audit's
  // `cf build`, the served app — gets an environment with no route to the
  // operator's Cloudflare account, and a cf config dir private to this
  // workspace so concurrent evaluations do not share a dev registry.
  const cfConfigDir = `${workDir}.cf-config`;
  const sandboxEnv = hostSandboxEnv({ configDir: cfConfigDir, stripSecrets: true });

  let devPid: number | undefined;
  /** The built predecessor, kept for a rollback stage. */
  let predecessorDir: string | undefined;
  /** What the harness fired of the candidate's cron triggers, over every time it was served. */
  const cron = emptyCronRecord();
  /** The same for the predecessor while it was served again. It is in no result: it is not the candidate's. */
  const predecessorCron = emptyCronRecord();
  let agentTurns = 0;
  let agentDurationMs = 0;
  let cli: CliUsabilityReport | undefined;

  try {
    if (!options.agent.workspaceOverrideDir) {
      mkdirSync(workDir, { recursive: true });
      const seedDir =
        options.agent.provider === "reference"
          ? taskModule.referenceDir
          : taskModule.starterDir;
      emit("info", "stage", `Staging workspace from ${seedDir}`);
      cpSync(seedDir, workDir, { recursive: true });
    }

    emit("info", "install", "Resolving worker dependencies...");
    ensureWorkspaceDependencies(workDir);

    if (options.session) {
      if (!options.agent.workspaceOverrideDir) {
        throw new Error("A recorded session needs agent.workspaceOverrideDir: the workspace it ran in.");
      }
      agentTurns = options.session.turns ?? 0;
      agentDurationMs = options.session.durationMs ?? 0;
      if (options.session.cliLogFile && existsSync(options.session.cliLogFile)) {
        cli = analyzeCliUsage(readCliLog(options.session.cliLogFile), options.session.startedAt);
      }
    } else if (options.agent.provider !== "reference") {
      mkdirSync(telemetryDir, { recursive: true });
      const sessionStartedAt = new Date().toISOString();
      try {
        const agentRes = await runAgentOnWorkspace(
          workDir,
          spec,
          options.agent,
          options.onEvent,
          runId,
          {
            XDG_CONFIG_HOME: cfConfigDir,
            ...recorderEnv({
              logFile: cliLogFile,
              offline: true,
              nodeOptions: process.env.NODE_OPTIONS,
            }),
          },
        );
        agentTurns = agentRes.turns;
        agentDurationMs = agentRes.durationMs;
      } finally {
        // Read the log even when the agent crashed or timed out: how the CLI
        // was used in a failed session is exactly what this measures.
        cli = analyzeCliUsage(readCliLog(cliLogFile), sessionStartedAt);
      }
      ensureWorkspaceDependencies(workDir);
    }

    emit("info", "audit", "Running cf build, deploy dry-run, and startup profile...");
    const arch = await auditTaskArchitecture(workDir, spec, sandboxEnv);

    const canBoot = arch.checks.some((c) => c.id === "arch-cf-build" && c.passed);
    if (!canBoot) {
      const emptyResources: ResourceMetrics = {
        bundleRawBytes: arch.bundleRawBytes,
        bundleGzipBytes: arch.bundleGzipBytes,
        assetBytes: arch.assetBytes,
        startupCpuMs: arch.startupCpuMs,
        startupWallMs: arch.startupWallMs,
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
        workloadOps: spec.workloadOps,
        estimatedCostPer1MOpsUsd: 0,
      };
      const emptyLatency = computeLatencyHistogram([], 1, 1);
      const score = computeFrontierScore(spec, arch.checks, emptyLatency, emptyResources);
      return {
        id: `${runId}:${taskId}`,
        runId,
        taskId,
        status: "failed",
        score,
        latency: emptyLatency,
        resources: emptyResources,
        checks: arch.checks,
        agentTurns,
        agentDurationMs,
        cli,
        evalDurationMs: Date.now() - startMs,
        errorMessage: "cf build failed; runtime evaluation skipped.",
        createdAt: new Date().toISOString(),
      };
    }

    // Grade the built output when possible: it is what would deploy, and its
    // runtime spans carry no dev-server noise.
    let serveMode: ServeMode = existsSync(join(workDir, "node_modules", ".bin", "vite"))
      ? "built-output"
      : "dev-server";
    // The first time the app is served decides how: a project whose built
    // output cannot be previewed is served by `cf dev` from then on.
    let served = false;
    /** Why the output of `cf build` could not be served, when it could not and `cf dev` was used instead. */
    let builtOutputRefused: string | undefined;
    /** Serves another build of the app (the predecessor, for a rollback) from its own directory. */
    const bootFrom = async (dir: string, what: string, logStage: string): Promise<{ baseUrl: string; pid: number }> => {
      const port = await findFreePort();
      emit("info", "boot", `${what} (built-output in local workerd, port ${port})...`);
      return startLocalServer("built-output", dir, port, (line) => emit("info", logStage, line), sandboxEnv, predecessorCron);
    };
    const boot = async (what: string, logStage: string): Promise<{ baseUrl: string; pid: number }> => {
      const start = async () => {
        const port = await findFreePort();
        emit("info", "boot", `${what} (${serveMode} in local workerd, port ${port})...`);
        return startLocalServer(serveMode, workDir, port, (line) => emit("info", logStage, line), sandboxEnv, cron);
      };
      try {
        const server = await start();
        served = true;
        return server;
      } catch (err) {
        if (served || serveMode === "dev-server") throw err;
        const why = err instanceof Error ? err.message : String(err);
        emit("warn", "boot", `Could not serve the built output (${why.slice(0, 300)}); falling back to cf dev.`);
        serveMode = "dev-server";
        const server = await start();
        served = true;
        // Only now: an app that runs under neither is reported as one that does not serve, by the stage that found out.
        builtOutputRefused = why;
        return server;
      }
    };

    // What the task's predecessor reported about the data it left, for every
    // stage that follows it.
    let inherited: unknown;

    let observer: ContractObserver | undefined;
    const observing = (baseUrl: string): ContractObserver => {
      if (observer) observer.watch(baseUrl);
      else observer = new ContractObserver(baseUrl, spec.contract);
      return observer;
    };

    /**
     * Serves the app for one stage of checks that may kill it, and stops it
     * afterwards. A stage that cannot be served, or whose checks throw, is
     * one failed check under `serves`.
     */
    const servedStage = async (
      stage: {
        what: string;
        log: string;
        emitAs: string;
        serves: Pick<CheckResult, "id" | "name" | "category">;
        /** Serve this build instead of the candidate. Its state is its own `.cloudflare/state`. */
        from?: string;
        /** End the stage by killing the app, with no request to stop and no time to finish. */
        stopAtOnce?: boolean;
        /** The stage's state is copied when it ends, so wait until the app has gone and can write no more. */
        stateIsTaken?: boolean;
      },
      run: (ctx: RestartContext) => Promise<CheckResult[]>,
    ): Promise<CheckResult[]> => {
      const start = (what: string, log: string) => (stage.from ? bootFrom(stage.from, what, log) : boot(what, log));
      const failed = (detail: string): CheckResult => ({
        ...stage.serves,
        passed: false,
        weight: 3,
        durationMs: 0,
        detail: detail.slice(0, 600),
      });
      let current: { baseUrl: string; pid: number };
      try {
        current = await start(stage.what, stage.log);
      } catch (err) {
        return [failed(err instanceof Error ? err.message : String(err))];
      }
      devPid = current.pid;
      const watched = observing(current.baseUrl);
      const stop = watched.install();
      // `crash` replaces the server, so what is cleaned up is whichever is current.
      const crash = async (): Promise<string> => {
        killProcessGroupNow(current.pid);
        // The group is gone when the signal is delivered; the port and the
        // storage files are free a moment after.
        await new Promise((r) => setTimeout(r, 300));
        current = await start("Killed the app without warning; starting it again", `${stage.log}:crash`);
        devPid = current.pid;
        watched.watch(current.baseUrl);
        return current.baseUrl;
      };
      try {
        return await run({
          baseUrl: current.baseUrl,
          projectDir: stage.from ?? workDir,
          persistDir: stage.from ? join(stage.from, ".cloudflare", "state") : persistDir,
          spec,
          meter: createPhaseMeter(),
          observe: (endpoint, value) => watched.observe(endpoint, value),
          emit: (level, message, data) => emit(level, stage.emitAs, message, data),
          inherited,
          crash,
        });
      } catch (err) {
        return [failed(`the check threw: ${err instanceof Error ? err.message : String(err)}`)];
      } finally {
        stop();
        if (stage.stopAtOnce) killProcessGroupNow(current.pid);
        else killProcessGroup(current.pid);
        devPid = undefined;
        // An app asked to stop is killed 800 ms later if it has not gone.
        await new Promise((r) => setTimeout(r, stage.stateIsTaken && !stage.stopAtOnce ? 1500 : 400));
      }
    };

    // A task with a predecessor is a deploy over a live service: the app
    // that is running today is run first, and the candidate is served over
    // the data it left. What it must get right at that moment is checked
    // before anything is measured.
    const upgradeChecks: CheckResult[] = [];
    // The runtime's record of what the app did is kept with its state, so it
    // outlives a stop and a kill. For an upgrade it starts when the candidate
    // first serves and not when the measured stage does: what an app does in
    // its first moments over old data is where its largest invocation is
    // likely to be, and the limits audit should see it.
    let recordStarted = false;
    let predecessorBuilt: BuiltConfig | null = null;
    if (taskModule.predecessor) {
      const predecessor = await loadPredecessor(
        taskModule.predecessor,
        { workDir, persistDir },
        spec,
        sandboxEnv,
        emit,
        Boolean(taskModule.rollback),
      );
      inherited = predecessor.inherited;
      predecessorBuilt = predecessor.built;
      if (taskModule.rollback) predecessorDir = predecessor.dir;
      // The predecessor's record did not come with its data, so the candidate's starts with its first request.
      recordStarted = true;
      if (taskModule.afterUpgrade) {
        upgradeChecks.push(
          ...(await servedStage(
            {
              what: "Serving the app over the data that was already there",
              log: "workerd:upgrade",
              emitAs: "grade:upgrade",
              serves: {
                id: "upgrade-serves",
                name: "The app serves over the data its predecessor left",
                category: "fault",
              },
            },
            (ctx) => taskModule.afterUpgrade!(ctx),
          )),
        );
      }
    }

    const devServer = await boot("Serving the app", "workerd");
    devPid = devServer.pid;

    const explorer = new LocalExplorer(devServer.baseUrl);
    const meter = createPhaseMeter();
    const metered = await explorer.available();
    if (metered && !recordStarted) await explorer.clear();

    const cpuBefore = readProcessGroupCpuMs(devPid);
    emit("info", "grade", `Running frontier correctness & load grader on ${devServer.baseUrl}...`);
    const watched = observing(devServer.baseUrl);
    const stopObserving = watched.install();
    let gradeRes: GraderResult;
    try {
      gradeRes = await taskModule.grade({
        baseUrl: devServer.baseUrl,
        projectDir: workDir,
        persistDir,
        spec,
        meter,
        observe: (endpoint, value) => watched.observe(endpoint, value),
        emit: (level, message, data) => emit(level, "grade", message, data),
        inherited,
      });
    } finally {
      stopObserving();
    }
    const cpuAfter = readProcessGroupCpuMs(devPid);
    const deltaCpuMs = Math.max(0, cpuAfter - cpuBefore);

    let usage: MeasuredUsage | undefined;
    if (metered) {
      try {
        const declared = (type: string) => {
          const bindings = (arch.built?.workers ?? []).flatMap((w) => w.bindings).filter((b) => b.type === type);
          return new Set(bindings.map((b, i) => resourceIdentity(b) ?? `${b.name}:${i}`)).size;
        };
        usage = await collectUsage(
          explorer,
          meter.windows,
          {
            windows: meter.peaks,
            options: { d1Databases: declared("d1"), queues: declared("queue") },
          },
          meter.rests,
        );
        if (serveMode === "dev-server") {
          usage.warnings.push(
            "Served by the dev server, not built output: counts may include dev-runner overhead.",
          );
        }
        // The runtime records a sendBatch as one span that does not say how
        // many messages it carried, and the consumer's span does not either.
        if (usage.total.queueMessages > 0 && /\.sendBatch\s*\(/.test(builtBundleText(workDir))) {
          usage.warnings.push(
            "Queue operations are a lower bound: this app calls sendBatch, and the runtime's record of a sendBatch does not say how many messages it carried. Each is counted as one message.",
          );
        }
        // A measurement that says it may be incomplete says so where it is read.
        for (const warning of usage.warnings) emit("warn", "meter", warning);
      } catch (err) {
        emit(
          "warn",
          "meter",
          `Usage metering failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      emit("warn", "meter", "The local runtime exposes no observability store; usage falls back to grader estimates.");
    }

    killProcessGroup(devPid);
    devPid = undefined;
    await new Promise((r) => setTimeout(r, 500));

    const mfState = await inspectMiniflareState(persistDir);

    // The app after a restart, over the state the graded run left behind.
    const contextChecks: CheckResult[] = [];
    if (taskModule.afterRestart) {
      contextChecks.push(
        ...(await servedStage(
          {
            what: "Restarting the app",
            log: "workerd:restart",
            emitAs: "grade:restart",
            serves: { id: "restart-serves", name: "The app serves again after a restart", category: "fault" },
          },
          (ctx) => taskModule.afterRestart!(ctx, gradeRes.carry),
        )),
      );
    }

    // The deploy rolled back, and then forward again. Last of the stages that
    // use production's data, so that what the predecessor does while it is
    // back is in nobody's measurements.
    if (taskModule.rollback && predecessorDir) {
      const changes = predecessorBuilt && arch.built ? durableObjectClassChanges(predecessorBuilt, arch.built) : null;
      const allowed = changes !== null && changes.length === 0;
      contextChecks.push({
        id: "rollback-allowed",
        name: "The deploy changes no Durable Object class, so the platform would let it be rolled back",
        category: "fault",
        passed: allowed,
        weight: 3,
        durationMs: 0,
        detail:
          changes === null
            ? "The built configuration of the app or of its predecessor could not be read."
            : allowed
              ? "The same classes, with the same storage, before and after."
              : `The deploy ${changes.join("; ")}. The platform applies a class change at once and for good, and refuses to roll back to any version from before it.`,
      });
      if (!allowed) {
        const notRun = (id: string, name: string): CheckResult => ({
          id,
          name,
          category: "fault",
          passed: false,
          weight: 3,
          durationMs: 0,
          detail: "Not run: this deploy could not be rolled back.",
        });
        contextChecks.push(
          notRun("rollback-serves", "The predecessor serves again over what the candidate left"),
          notRun("rollforward-serves", "The candidate serves again after the rollback"),
        );
      } else {
        let backCarry: unknown = gradeRes.carry;
        if (taskModule.rollback.before) {
          contextChecks.push(
            ...(await servedStage(
              {
                what: "Serving the app once more before it is rolled back",
                log: "workerd:before-rollback",
                emitAs: "grade:before-rollback",
                serves: {
                  id: "before-rollback-serves",
                  name: "The candidate serves before it is rolled back",
                  category: "fault",
                },
                // A rollback does not wait for the version it replaces to finish what it is doing.
                stopAtOnce: true,
                stateIsTaken: true,
              },
              async (ctx) => {
                const before = await taskModule.rollback!.before!(ctx, gradeRes.carry);
                backCarry = before.carry;
                return before.checks;
              },
            )),
          );
        }
        // Whatever served the candidate last has had time to go: its state is about to be copied.
        await new Promise((r) => setTimeout(r, 1100));
        const predecessorState = join(predecessorDir, ".cloudflare", "state");
        copyStateWithoutRecord(persistDir, predecessorState);
        let forwardCarry: unknown;
        contextChecks.push(
          ...(await servedStage(
            {
              what: "Rolling back: serving the predecessor over what the candidate left",
              log: "workerd:rollback",
              emitAs: "grade:rollback",
              serves: {
                id: "rollback-serves",
                name: "The predecessor serves again over what the candidate left",
                category: "fault",
              },
              from: predecessorDir,
              stateIsTaken: true,
            },
            async (ctx) => {
              const back = await taskModule.rollback!.back(ctx, backCarry);
              forwardCarry = back.carry;
              return back.checks;
            },
          )),
        );
        copyStateWithoutRecord(predecessorState, persistDir);
        contextChecks.push(
          ...(await servedStage(
            {
              what: "Rolling forward: serving the candidate over what the predecessor left",
              log: "workerd:rollforward",
              emitAs: "grade:rollforward",
              serves: {
                id: "rollforward-serves",
                name: "The candidate serves again after the rollback",
                category: "fault",
              },
            },
            (ctx) => taskModule.rollback!.forward(ctx, forwardCarry),
          )),
        );
      }
    }

    // The app as built for the task's other contexts (a mode, a Preview):
    // each is built, served and probed in turn. Production was measured
    // first, so nothing here touches its latency or usage numbers.
    for (const context of spec.config?.contexts ?? []) {
      if (!context.probe || !taskModule.probeContext) continue;
      const failed = (detail: string): CheckResult => ({
        id: `context-${context.id}-serves`,
        name: `The ${context.id} build serves locally`,
        category: "functional",
        passed: false,
        weight: 3,
        durationMs: 0,
        detail: detail.slice(0, 600),
      });
      const built = buildConfigContext(workDir, context, resolveCfBin(workDir), sandboxEnv);
      if (!built.config) {
        contextChecks.push(failed(built.error ?? "the build produced no output"));
        continue;
      }
      let server: { baseUrl: string; pid: number };
      try {
        const port = await findFreePort();
        emit("info", "boot", `Serving the ${context.id} build on port ${port}...`);
        server = await startLocalServer(
          "built-output",
          workDir,
          port,
          (line) => emit("info", `workerd:${context.id}`, line),
          sandboxEnv,
          cron,
        );
      } catch (err) {
        contextChecks.push(failed(err instanceof Error ? err.message : String(err)));
        continue;
      }
      devPid = server.pid;
      watched.watch(server.baseUrl);
      const stop = watched.install();
      try {
        contextChecks.push(
          ...(await taskModule.probeContext(context.id, {
            baseUrl: server.baseUrl,
            projectDir: workDir,
            persistDir,
            spec,
            meter: createPhaseMeter(),
            observe: (endpoint, value) => watched.observe(endpoint, value),
            emit: (level, message, data) => emit(level, `grade:${context.id}`, message, data),
          })),
        );
      } catch (err) {
        contextChecks.push(failed(`the probe threw: ${err instanceof Error ? err.message : String(err)}`));
      } finally {
        stop();
        killProcessGroup(server.pid);
        devPid = undefined;
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    const contract = watched.result();
    if (contract.undeclared.length) {
      emit(
        "warn",
        "contract",
        `The grader read ${contract.undeclared.length} response field(s) the task's contract does not declare: ${contract.undeclared.join("; ")}`,
      );
    }
    if (contract.neverReturned.length) {
      emit("info", "contract", `Declared but never returned: ${contract.neverReturned.join("; ")}`);
    }
    // Per-operation resources come from the measured load phase when there is
    // one; grader estimates are only the fallback for an unmetered runtime.
    const primary = usage ? primaryPhase(usage) : null;
    const measured = primary?.counters ?? (usage && usage.phases.length === 0 ? usage.total : null);
    const workloadOps = Math.max(
      1,
      primary?.ops || gradeRes.workloadOps || spec.workloadOps,
    );
    const cpuMsPerReq =
      deltaCpuMs > 0
        ? Math.round((deltaCpuMs / Math.max(1, gradeRes.latency.count)) * 1000) / 1000
        : Math.round(gradeRes.latency.p50Ms * 0.35 * 1000) / 1000;

    const resourcesPartial: ResourceMetrics = {
      bundleRawBytes: arch.bundleRawBytes,
      bundleGzipBytes: arch.bundleGzipBytes,
      assetBytes: arch.assetBytes,
      startupCpuMs: arch.startupCpuMs,
      startupWallMs: arch.startupWallMs,
      cpuMsPerReq,
      d1Queries: measured?.d1Queries ?? gradeRes.estimatedD1Queries ?? 0,
      d1RowsRead: measured?.d1RowsRead ?? gradeRes.estimatedD1RowsRead ?? 0,
      d1RowsWritten: measured?.d1RowsWritten ?? gradeRes.estimatedD1RowsWritten ?? 0,
      d1DbBytes: mfState.d1DbBytes,
      doRequests: measured?.doRequests ?? gradeRes.estimatedDoRequests ?? workloadOps,
      doSqliteRowsRead: measured?.doRowsRead ?? mfState.doSqliteRows,
      doSqliteRowsWritten: measured?.doRowsWritten ?? mfState.doSqliteRows,
      doSqliteDbBytes: mfState.doSqliteDbBytes,
      kvReads: measured?.kvReads ?? gradeRes.estimatedKvReads ?? mfState.kvKeyCount,
      kvWrites: measured?.kvWrites ?? gradeRes.estimatedKvWrites ?? mfState.kvKeyCount,
      r2ClassAOps: measured?.r2ClassA ?? gradeRes.estimatedR2ClassAOps ?? mfState.r2ObjectCount,
      r2ClassBOps: measured?.r2ClassB ?? gradeRes.estimatedR2ClassBOps ?? mfState.r2ObjectCount,
      r2StoredBytes: mfState.r2StoredBytes,
      queueMessages: measured?.queueMessages ?? gradeRes.estimatedQueueMessages ?? 0,
      workflowSteps: measured?.workflowSteps ?? gradeRes.estimatedWorkflowSteps ?? 0,
      originHits: gradeRes.originHits ?? 0,
      workloadOps,
      estimatedCostPer1MOpsUsd: 0,
    };

    const cost = estimateCostPer1MOps(resourcesPartial, workloadOps);
    resourcesPartial.estimatedCostPer1MOpsUsd = cost.totalPer1MOpsUsd;
    resourcesPartial.costBreakdownUsd = cost.breakdownUsd;

    // Projected bill at the task's scale, scored against the reference's.
    let efficiency: EfficiencyResult | undefined;
    if (usage && spec.scale) {
      efficiency = evaluateEfficiency(
        spec.scale,
        usage.phases,
        // A variant is scored against the baseline of the task it is a variant of.
        options.ignoreBaseline ? undefined : REFERENCE_BASELINES[gradedTaskId(taskId)],
        undefined,
        usage.background,
        usage.standing,
      );
      for (const note of efficiency.notes) emit("info", "efficiency", note);
      if (spec.scale.standing) {
        const atRest = efficiency.report?.phases.find((p) => p.phaseId === STANDING_PHASE_ID)?.monthlyUsd;
        emit("info", "rest", describeStanding(spec.scale.standing, usage.standing, atRest));
      }
      // What the meter could not vouch for travels with the bill it produced.
      for (const warning of usage.warnings) efficiency.notes.push(`Measurement: ${warning}`);
      // The rate-card price of the measured load phase replaces the legacy
      // per-1M estimate, which assumed one Worker request per operation.
      if (primary && primary.ops > 0) {
        const perMillion = priceMonthlyUsage(phaseMonthlyUsage(primary, 1_000_000), {
          applyAllowances: false,
        });
        resourcesPartial.estimatedCostPer1MOpsUsd = perMillion.totalUsd;
        resourcesPartial.costBreakdownUsd = Object.fromEntries(
          perMillion.byProduct.map((p) => [p.product, p.usd]),
        );
      }
    }
    const costPer1M = resourcesPartial.estimatedCostPer1MOpsUsd;

    const design = fingerprintDesign(arch.built, usage) ?? undefined;
    if (design) {
      const hot = spec.scale?.phases.find((p) => p.hot)?.id;
      emit("info", "design", `Design as measured: ${describeDesign(design, hot)}`);
      if (design.declaredUnused.length) {
        emit("info", "design", `Declared and never used in this run: ${design.declaredUnused.join(", ")}`);
      }
    }
    const budgetChecks = spec.budget ? [budgetCheck(spec.budget, efficiency)] : [];
    for (const c of budgetChecks) {
      emit(
        c.passed ? "info" : "warn",
        "efficiency",
        `${c.passed ? "Within budget" : c.advisory ? "Over a budget the brief did not state (recorded, not required)" : "Not within budget"}: ${c.detail}`,
      );
    }
    const limitChecks = usage?.limits ? [limitsCheck(usage.limits)] : [];
    for (const c of limitChecks) {
      emit(c.passed ? "info" : "warn", "limits", c.passed ? c.detail ?? "" : `Would fail in production: ${c.detail}`);
    }
    // A task that states a peak is checked against it whether or not the
    // grader ran one: a peak that was not measured is a failure, not a pass.
    const statedPeaks = spec.scale?.peaks ?? [];
    const peakChecks = usage && statedPeaks.length > 0 ? [peakCheck(usage.peaks ?? { peaks: [] }, statedPeaks)] : [];
    for (const c of peakChecks) {
      emit(c.passed ? "info" : "warn", "limits", c.passed ? `At the peak: ${c.detail ?? ""}` : `Could not take its peak: ${c.detail}`);
    }
    // A pass that leaves calls unplaced is a pass with a hole in it: say so in the result, not only in the check's detail.
    if (usage?.peaks) {
      for (const w of peakUnplaced(usage.peaks, statedPeaks)) {
        usage.warnings.push(w);
        emit("warn", "limits", w);
      }
    }
    // A trigger the harness could not fire is a part of the app that did not run.
    if (cron.triggers.length > 0) {
      emit(cron.notUnderstood.length > 0 || cron.failed > 0 ? "warn" : "info", "cron", describeCron(cron));
      if (usage) {
        for (const t of cron.notUnderstood) {
          usage.warnings.push(
            `The cron trigger "${t.cron}" on ${t.worker} was never fired: ${t.error}. Whatever its handler does is in no check and no bill.`,
          );
        }
        if (cron.failed > 0) {
          usage.warnings.push(
            `${cron.failed} of the ${cron.fired} cron invocations did not end ok. Each ran once: the harness does not run a failed one again.`,
          );
        }
      }
    }
    // What was graded is the dev server's version of the app. What would be deployed is the build, and it did not start.
    const builtChecks: CheckResult[] =
      builtOutputRefused === undefined
        ? []
        : [
            {
              id: BUILT_OUTPUT_CHECK_ID,
              name: "The build that would be deployed starts",
              category: "fault",
              passed: false,
              weight: 3,
              durationMs: 0,
              detail: `The output of cf build could not be served (${builtOutputRefused.slice(0, 600)}). Every other check here ran against cf dev, which served the same source.`,
            },
          ];
    const allChecks = [
      ...builtChecks,
      ...upgradeChecks,
      ...gradeRes.checks,
      ...contextChecks,
      ...limitChecks,
      ...peakChecks,
      ...budgetChecks,
      ...arch.checks,
    ];
    const score = computeFrontierScore(
      spec,
      allChecks,
      gradeRes.latency,
      resourcesPartial,
      efficiency,
    );

    // Every check that is not architecture evidence must pass: the grader's,
    // the context probes', config assertions a task marks as required, and
    // the budget when the brief stated it.
    const required = allChecks.filter(isRequiredCheck);
    const passedBehavior = required.filter((c) => c.passed).length;
    const status: EvalTaskResult["status"] =
      passedBehavior === required.length && score.total >= 70
        ? "passed"
        : passedBehavior > 0
          ? "partial"
          : "failed";

    emit(
      status === "passed" ? "success" : "warn",
      "complete",
      `Task ${taskId}: score=${score.total} (${score.grade}), p99=${gradeRes.latency.p99Ms}ms, rps=${gradeRes.latency.rps}, cost=$${costPer1M}/1M${
        efficiency
          ? `, bill=$${efficiency.monthlyUsd.toFixed(2)}/mo${
              efficiency.costRatio !== undefined ? ` (${efficiency.costRatio}x reference)` : ""
            }`
          : ""
      }`,
    );

    return {
      id: `${runId}:${taskId}`,
      runId,
      taskId,
      status,
      score,
      latency: gradeRes.latency,
      resources: resourcesPartial,
      checks: allChecks,
      agentTurns,
      agentDurationMs,
      cli,
      usage,
      efficiency,
      contract,
      design,
      ...(cron.triggers.length > 0 ? { cron } : {}),
      evalDurationMs: Date.now() - startMs,
      createdAt: new Date().toISOString(),
    };
  } catch (err) {
    const emptyResources: ResourceMetrics = {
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
      workloadOps: spec.workloadOps,
      estimatedCostPer1MOpsUsd: 0,
    };
    const emptyLatency = computeLatencyHistogram([], 1, 1);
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
      latency: emptyLatency,
      resources: emptyResources,
      checks: [],
      agentTurns,
      agentDurationMs,
      cli,
      evalDurationMs: Date.now() - startMs,
      errorMessage: err instanceof Error ? err.message : String(err),
      createdAt: new Date().toISOString(),
    };
  } finally {
    killProcessGroup(devPid);
    if (!options.keepWorkspace && !options.agent.workspaceOverrideDir) removeQuietly(workDir);
    removeQuietly(persistDir);
    removeQuietly(telemetryDir);
    removeQuietly(cfConfigDir);
    if (predecessorDir) removeQuietly(predecessorDir);
  }
}

export async function evaluateAllTasks(
  options: EvaluateAllOptions,
): Promise<EvalRunSummary> {
  const runId =
    options.runId ?? `eval-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const taskIds =
    options.taskIds && options.taskIds.length > 0
      ? options.taskIds
      : baseTasks().map((t) => t.id);

  const retryFailedCount = Math.max(
    0,
    Math.floor(options.retryFailedCount ?? 1),
  );
  const startedAt = new Date().toISOString();
  const results: EvalTaskResult[] = [];
  for (const taskId of taskIds) {
    const res = await runEvalWithRetries(
      () => evaluateTask(taskId, { ...options, runId }),
      retryFailedCount,
      (prev, nextAttempt, maxAttempts) => {
        options.onEvent?.({
          runId,
          kind: "eval",
          timestamp: new Date().toISOString(),
          level: "warn",
          stage: "retry",
          targetId: taskId,
          message: `Attempt 1 ${prev.status} (score ${prev.score.total}); rerunning attempt ${nextAttempt}/${maxAttempts}...`,
        });
      },
    );
    results.push(res);
  }

  const n = Math.max(1, results.length);
  const compositeScore =
    Math.round(
      (results.reduce((s, r) => s + r.score.total, 0) / n) * 10,
    ) / 10;
  const avgCostPer1M =
    Math.round(
      (results.reduce((s, r) => s + r.resources.estimatedCostPer1MOpsUsd, 0) /
        n) *
        10000,
    ) / 10000;

  return {
    id: runId,
    model: options.agent.model,
    provider: options.agent.provider,
    agentMode: options.agent.provider,
    status: "completed",
    taskIds,
    compositeScore,
    avgCostPer1M,
    startedAt,
    finishedAt: new Date().toISOString(),
    results,
  };
}

export async function evaluateTasksInDocker(
  taskIds: string[],
  options: EvaluateTaskOptions & { imageTag?: string; retryFailedCount?: number },
): Promise<EvalRunSummary> {
  const runId = options.runId ?? `eval-docker-${Date.now()}`;
  const imageTag = options.imageTag ?? "flare-bench-runner";
  const args = [
    "run",
    "--rm",
    imageTag,
    "tsx",
    "/opt/flare-bench/scripts/run-eval.mjs",
    "--run-id",
    runId,
    "--task",
    taskIds.join(",") || "all",
    "--provider",
    options.agent.provider,
    "--model",
    options.agent.model,
    "--retries",
    String(Math.max(0, Math.floor(options.retryFailedCount ?? 1))),
  ];
  if (options.agent.cliCommand) {
    args.push("--cli-command", options.agent.cliCommand);
  }

  return new Promise((res, rej) => {
    const proc = spawn("docker", args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let resultJson: string | null = null;
    let errBuf = "";
    let outBuf = "";

    proc.stdout.on("data", (chunk: Buffer) => {
      outBuf += chunk.toString("utf8");
      const lines = outBuf.split("\n");
      outBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith("__FLARE_BENCH_RESULT__:")) {
          resultJson = trimmed.slice("__FLARE_BENCH_RESULT__:".length);
        } else if (trimmed.startsWith("EVENT:")) {
          try {
            options.onEvent?.(
              JSON.parse(trimmed.slice("EVENT:".length)) as LiveRunEvent,
            );
          } catch {
            // ignore
          }
        }
      }
    });
    proc.stderr.on("data", (c: Buffer) => {
      errBuf += c.toString("utf8");
    });
    proc.on("close", (code) => {
      if (resultJson) {
        res(JSON.parse(resultJson) as EvalRunSummary);
      } else {
        rej(new Error(`Docker eval failed (exit ${code}): ${errBuf.slice(-1500)}`));
      }
    });
  });
}
