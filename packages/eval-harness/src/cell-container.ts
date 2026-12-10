import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  CELL_CONTAINER_PATHS,
  CELL_IMAGE_PINS,
  DEFAULT_CELL_LIMITS,
  cellImageTag,
  containerDeadlineMs,
  containerName,
  dockerBuildArgs,
  dockerRunArgs,
  getHarnessSpec,
  type CellContainerLimits,
  type CellContainerRun,
  type CellResult,
  type ContainerProvenance,
  type EgressPolicy,
  type ExperimentCell,
  type HarnessId,
} from "@flare-bench/core";
import { cellPaths, type CellOutcome, type CellRunOptions } from "./cells.ts";
import { placeRecorder, recorderEnv } from "./cli-recorder/index.ts";
import { getHarnessAdapter } from "./harnesses/adapters.ts";
import { sessionSpawnCommand } from "./harnesses/session.ts";
import { resolveSkillsVariant } from "./harnesses/skills.ts";
import { depsFingerprint } from "./runner.ts";
import { TASK_MODULES } from "./tasks/registry.ts";

/**
 * The Docker half of container isolation: building the cell image and
 * running one cell in one container. What the container is asked for is
 * decided in `@flare-bench/core` (`dockerRunArgs`); this file only assembles
 * the build context, calls Docker and brings the result back.
 */

/** Files of the repository the image is built from. Nothing else is sent to Docker. */
const CONTEXT_ROOT_FILES = ["pnpm-workspace.yaml", "tsconfig.base.json"];
const CONTEXT_DIRS = ["packages", "containers/cell"];
const CONTEXT_SKIP = new Set(["node_modules", ".cloudflare", "dist", ".vite", ".wrangler", ".git"]);

export interface DepsManifestEntry {
  fingerprint: string;
  package: { dependencies: Record<string, string>; devDependencies: Record<string, string> };
  /** Tasks whose starter declares exactly these dependencies. */
  tasks: string[];
}

/**
 * The dependency sets of every task starter, keyed the way the runner's
 * install cache keys them. The image installs each once at build time, so a
 * cell starts without touching the npm registry and every cell of an image
 * gets the same dependency tree.
 */
export function taskDepsManifest(): DepsManifestEntry[] {
  const byFingerprint = new Map<string, DepsManifestEntry>();
  for (const [taskId, mod] of Object.entries(TASK_MODULES)) {
    const pkgFile = join(mod.starterDir, "package.json");
    if (!existsSync(pkgFile)) continue;
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const fingerprint = depsFingerprint(pkg);
    const entry = byFingerprint.get(fingerprint) ?? {
      fingerprint,
      package: {
        dependencies: pkg.dependencies ?? {},
        devDependencies: pkg.devDependencies ?? {},
      },
      tasks: [],
    };
    entry.tasks.push(taskId);
    byFingerprint.set(fingerprint, entry);
  }
  return [...byFingerprint.values()]
    .map((e) => ({ ...e, tasks: e.tasks.sort() }))
    .sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir).sort()) {
    if (CONTEXT_SKIP.has(name)) continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path, out);
    else if (stat.isFile()) out.push(path);
  }
}

/** Every file that goes into the image, relative to the repository root, sorted. */
export function cellImageContextFiles(repoRoot: string): string[] {
  const files: string[] = [];
  for (const name of CONTEXT_ROOT_FILES) {
    if (existsSync(join(repoRoot, name))) files.push(join(repoRoot, name));
  }
  for (const dir of CONTEXT_DIRS) {
    if (existsSync(join(repoRoot, dir))) walk(join(repoRoot, dir), files);
  }
  return files.map((f) => relative(repoRoot, f)).sort();
}

/**
 * A digest of everything the image is built from: the files, the pins and the
 * dependency manifest. Two checkouts with the same digest build the same
 * harness; any change to a grader, a task or a pinned tool is a new digest.
 */
export function cellImageContextDigest(repoRoot: string): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(CELL_IMAGE_PINS));
  hash.update(JSON.stringify(taskDepsManifest()));
  for (const rel of cellImageContextFiles(repoRoot)) {
    hash.update(`\0${rel}\0`);
    hash.update(readFileSync(join(repoRoot, rel)));
  }
  return hash.digest("hex");
}

/** Writes the build context to a fresh directory and returns it. */
export function assembleCellImageContext(repoRoot: string, targetDir?: string): string {
  const dir = targetDir ?? mkdtempSync(join(tmpdir(), "flare-bench-cell-image-"));
  for (const rel of cellImageContextFiles(repoRoot)) {
    const to = join(dir, rel);
    mkdirSync(join(to, ".."), { recursive: true });
    cpSync(join(repoRoot, rel), to);
  }
  writeFileSync(
    join(dir, "containers", "cell", "deps-manifest.json"),
    JSON.stringify(taskDepsManifest(), null, 2),
  );
  return dir;
}

export interface DockerExec {
  (args: string[], options?: { timeoutMs?: number; onLine?: (line: string) => void; env?: NodeJS.ProcessEnv }): Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
  }>;
}

/** Runs the docker CLI. Output is collected and, when asked, streamed by line. */
export function dockerExec(bin = "docker"): DockerExec {
  return (args, options = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        env: options.env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const feed = (chunk: Buffer, sink: "out" | "err") => {
        const text = chunk.toString("utf8");
        if (sink === "out") stdout = (stdout + text).slice(-200_000);
        else stderr = (stderr + text).slice(-200_000);
        if (options.onLine) for (const line of text.split("\n")) if (line.trim()) options.onLine(line);
      };
      child.stdout.on("data", (c: Buffer) => feed(c, "out"));
      child.stderr.on("data", (c: Buffer) => feed(c, "err"));
      const timer = options.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, options.timeoutMs)
        : undefined;
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      });
    });
}

export function dockerAvailable(bin = "docker"): boolean {
  const res = spawnSync(bin, ["version", "--format", "{{.Server.Version}}"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  return res.status === 0 && res.stdout.trim().length > 0;
}

export interface EnsureImageOptions {
  repoRoot: string;
  /** Harness CLIs to install; defaults to every pinned one. */
  harnesses?: HarnessId[];
  rebuild?: boolean;
  exec?: DockerExec;
  onLine?: (line: string) => void;
}

export interface CellImage {
  tag: string;
  imageId: string | null;
  built: boolean;
  contextDigest: string;
}

async function imageId(exec: DockerExec, tag: string): Promise<string | null> {
  const res = await exec(["image", "inspect", "--format", "{{.Id}}", tag]);
  return res.code === 0 ? res.stdout.trim() || null : null;
}

/**
 * Returns the cell image for this checkout, building it if it does not exist.
 * The tag is the context digest, so an image is reused exactly as long as
 * nothing it was built from has changed.
 */
export async function ensureCellImage(options: EnsureImageOptions): Promise<CellImage> {
  const exec = options.exec ?? dockerExec();
  const contextDigest = cellImageContextDigest(options.repoRoot);
  const tag = cellImageTag(contextDigest, options.harnesses);
  if (!options.rebuild) {
    const existing = await imageId(exec, tag);
    if (existing) return { tag, imageId: existing, built: false, contextDigest };
  }
  const contextDir = assembleCellImageContext(options.repoRoot);
  try {
    const res = await exec(
      dockerBuildArgs({
        tag,
        dockerfile: join(contextDir, "containers", "cell", "Dockerfile"),
        contextDir,
        harnesses: options.harnesses,
      }),
      { onLine: options.onLine, timeoutMs: 30 * 60 * 1000 },
    );
    if (res.code !== 0) {
      throw new Error(`docker build failed (exit ${res.code}): ${res.stderr.slice(-2000)}`);
    }
  } finally {
    rmSync(contextDir, { recursive: true, force: true });
  }
  return { tag, imageId: await imageId(exec, tag), built: true, contextDigest };
}

export interface ContainerRunnerOptions {
  image: CellImage;
  /** Host path of the plan the cells come from. */
  planFile: string;
  limits?: Partial<CellContainerLimits>;
  network?: string;
  /** Extra host variables to pass by name, besides the harness's credentials. */
  passEnv?: string[];
  mounts?: CellContainerRun["mounts"];
  /** Extra arguments for the in-container `matrix run-cell`. */
  innerArgs?: string[];
  /**
   * Confine each session's network. With an allowlist, `allow` holds what
   * the operator adds to the hosts the harness itself needs.
   */
  egress?: EgressPolicy;
  hostEnv?: NodeJS.ProcessEnv;
  exec?: DockerExec;
  onLine?: (cell: ExperimentCell, line: string) => void;
}

/** The harness CLI the image pins for a cell, or null for a harness that is not a CLI. */
function pinnedHarness(harness: HarnessId): string | null {
  return (CELL_IMAGE_PINS.harnesses as Partial<Record<HarnessId, string>>)[harness] ?? null;
}

/**
 * A `runCell` that runs each cell in its own container.
 *
 * The container stages, runs and grades the cell on its own filesystem and
 * exports the cell directory, without installed dependencies, to the host's
 * work root. A cell that leaves no result is an infrastructure failure and
 * throws, so `runMatrix` records it as failed and retries it next time.
 */
export function containerCellRunner(
  options: ContainerRunnerOptions,
): (cell: ExperimentCell, cellOptions: CellRunOptions) => Promise<CellOutcome> {
  const exec = options.exec ?? dockerExec();
  const hostEnv = options.hostEnv ?? process.env;
  const limits = { ...DEFAULT_CELL_LIMITS, ...(options.limits ?? {}) };
  const network = options.network ?? "bridge";
  const confines = options.egress?.mode === "allowlist";
  const egressArgs = confines
    ? ["--egress", "allowlist", ...(options.egress?.allow ?? []).flatMap((host) => ["--egress-allow", host])]
    : [];

  return async (cell, cellOptions) => {
    const harness = getHarnessSpec(cell.harness);
    if (!harness) throw new Error(`Unknown harness: ${cell.harness}`);
    if (harness.kind === "handoff") {
      throw new Error(
        "A handoff cell is driven from outside the harness, so it cannot run in a cell container. Stage it on the host, or use a CLI harness.",
      );
    }

    const adapter = getHarnessAdapter(cell.harness);
    const passEnv = [
      ...(adapter?.authEnv ?? []),
      ...Object.values(adapter?.authAliases ?? {}),
      ...(options.passEnv ?? []),
    ].filter((name) => Boolean(hostEnv[name]));

    // Resolve skills on the host so the pinned commit is in the cache before
    // the container, which only gets to read it, starts.
    const usesSkills = cell.skills !== "none";
    if (usesSkills) resolveSkillsVariant(cell.skills, cellOptions.skillsOptions);

    // Docker creates a missing `--volume` source as an empty directory, which
    // would turn a mistyped path into a confusing failure inside the cell.
    for (const source of [options.planFile, ...(options.mounts ?? []).map((m) => m.source)]) {
      if (!existsSync(source)) throw new Error(`Nothing to mount at ${source}`);
    }

    const paths = cellPaths(cellOptions.workRoot, cell.id);
    rmSync(paths.root, { recursive: true, force: true });
    mkdirSync(paths.root, { recursive: true });

    const name = containerName(
      cell.matrixId,
      cell.id,
      createHash("sha256").update(`${cellOptions.workRoot}\0${cell.id}`).digest("hex"),
    );
    const args = dockerRunArgs({
      image: options.image.tag,
      name,
      cellId: cell.id,
      outDir: paths.root,
      planFile: options.planFile,
      ...(usesSkills ? { skillsCacheDir: cellOptions.skillsOptions.cacheDir } : {}),
      limits,
      network,
      passEnv,
      mounts: options.mounts,
      labels: { "flare-bench.matrix": cell.matrixId, "flare-bench.task": cell.taskId },
      innerArgs: [...(options.innerArgs ?? []), ...egressArgs],
      confinesEgress: confines,
    });

    // A container left over from an interrupted run would hold the name.
    await exec(["rm", "--force", name]);
    const started = Date.now();
    const res = await exec(args, {
      env: hostEnv,
      timeoutMs: containerDeadlineMs(cell.budget),
      onLine: options.onLine ? (line) => options.onLine?.(cell, line) : undefined,
    });
    const containerMs = Date.now() - started;
    if (res.timedOut) await exec(["rm", "--force", name]);

    if (!existsSync(paths.resultFile)) {
      const why = res.timedOut
        ? `stopped after ${Math.round(containerMs / 1000)}s without a result`
        : `exited ${res.code} without a result`;
      throw new Error(`Cell container ${why}: ${res.stderr.trim().slice(-1200) || "no output"}`);
    }

    const result = JSON.parse(readFileSync(paths.resultFile, "utf8")) as CellResult;
    const container: ContainerProvenance = {
      image: options.image.tag,
      imageId: options.image.imageId,
      limits,
      network,
      pins: { node: CELL_IMAGE_PINS.node, harness: pinnedHarness(cell.harness) },
      containerMs,
    };
    // Paths in the result are the container's; point them at the export.
    const onHost: CellResult = { ...result, artifactsDir: paths.root, container };
    writeFileSync(paths.resultFile, JSON.stringify(onHost, null, 2));
    return { kind: "graded", result: onHost };
  };
}

export interface IsolationCheck {
  name: string;
  ok: boolean;
  detail: string;
}

/** What the probe reports about the process a session would be. */
interface IsolationProbe {
  uid: number;
  gid: number;
  groups: number[];
  capEff: string | null;
  noNewPrivs: string | null;
  readHarness: string;
  readHost: string;
  writeHarness: string;
  writeWorkspace: string;
  readSkills: string;
  recorderLoaded: boolean;
  writeRecorder: string;
  writeCliLog: string;
}

const ISOLATION_PROBE = `
const fs = require("node:fs");
const attempt = (fn) => { try { fn(); return "ok"; } catch (e) { return e.code || String(e); } };
const status = (() => { try { return fs.readFileSync("/proc/self/status", "utf8"); } catch { return ""; } })();
const field = (name) => {
  for (const line of status.split("\\n")) {
    if (line.startsWith(name + ":")) return line.slice(name.length + 1).trim();
  }
  return null;
};
const [harness, host, skills, recorder] = process.argv.slice(1);
process.stdout.write(JSON.stringify({
  uid: process.getuid(),
  gid: process.getgid(),
  groups: process.getgroups(),
  capEff: field("CapEff"),
  noNewPrivs: field("NoNewPrivs"),
  readHarness: attempt(() => fs.readdirSync(harness)),
  readHost: attempt(() => fs.readdirSync(host)),
  writeHarness: attempt(() => fs.writeFileSync(harness + "/.probe", "x")),
  writeWorkspace: attempt(() => fs.writeFileSync("probe.txt", "x")),
  readSkills: attempt(() => fs.readdirSync(skills)),
  recorderLoaded: Object.keys(require.cache).includes(recorder),
  writeRecorder: attempt(() => fs.appendFileSync(recorder, "//")),
  writeCliLog: attempt(() => fs.appendFileSync(process.env.FLARE_BENCH_CLI_LOG, "")),
}));
`;

/**
 * Starts a process exactly the way a session is started and reports what it
 * can reach. Run inside the cell image (`matrix image --check`): it is the
 * evidence that the harness's files, with every grader and reference
 * solution, are out of an agent's reach.
 */
export function checkSessionIsolation(runAs: string): { ok: boolean; checks: IsolationCheck[] } {
  // Laid out like a cell: a root-owned directory holding the recorder, with
  // the workspace and the CLI log handed to the session user.
  const root = mkdtempSync(join(tmpdir(), "isolation-probe-"));
  chmodSync(root, 0o755);
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const cliLog = join(root, "cli.jsonl");
  writeFileSync(cliLog, "");
  const recorder = placeRecorder(join(root, "session"));
  const own = spawnSync("chown", ["-R", `${runAs}:`, workspace, cliLog], { encoding: "utf8" });
  const launch = sessionSpawnCommand(
    process.execPath,
    [
      "-e",
      ISOLATION_PROBE,
      CELL_CONTAINER_PATHS.repo,
      CELL_CONTAINER_PATHS.host,
      CELL_CONTAINER_PATHS.skillsCache,
      recorder,
    ],
    runAs,
  );
  const proc = spawnSync(launch.file, launch.args, {
    cwd: workspace,
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: process.env.PATH ?? "", ...recorderEnv({ logFile: cliLog, offline: true, recorderPath: recorder }) },
  });
  rmSync(root, { recursive: true, force: true });
  if (own.status !== 0 || proc.status !== 0) {
    return {
      ok: false,
      checks: [
        {
          name: "A process can be started as the session user",
          ok: false,
          detail: (own.stderr || proc.stderr || proc.error?.message || `exit ${proc.status}`).trim().slice(0, 400),
        },
      ],
    };
  }
  const p = JSON.parse(proc.stdout) as IsolationProbe;
  const denied = (outcome: string) => outcome === "EACCES" || outcome === "EPERM";
  const checks: IsolationCheck[] = [
    { name: "The session is not root", ok: p.uid !== 0 && p.gid !== 0, detail: `uid=${p.uid} gid=${p.gid}` },
    {
      name: "The session holds none of root's groups",
      ok: !p.groups.includes(0),
      detail: `groups=${p.groups.join(",")}`,
    },
    {
      name: "The session has no capabilities",
      ok: p.capEff !== null && /^0+$/.test(p.capEff),
      detail: `CapEff=${p.capEff}`,
    },
    {
      name: "The session cannot gain privileges",
      ok: p.noNewPrivs === "1",
      detail: `NoNewPrivs=${p.noNewPrivs}`,
    },
    {
      name: "The session cannot read the harness (graders, reference solutions)",
      ok: denied(p.readHarness),
      detail: `readdir ${CELL_CONTAINER_PATHS.repo}: ${p.readHarness}`,
    },
    {
      name: "The session cannot write to the harness",
      ok: denied(p.writeHarness),
      detail: `write ${CELL_CONTAINER_PATHS.repo}: ${p.writeHarness}`,
    },
    {
      name: "The session cannot read the host's mounts",
      ok: denied(p.readHost),
      detail: `readdir ${CELL_CONTAINER_PATHS.host}: ${p.readHost}`,
    },
    {
      name: "The session can write its workspace",
      ok: p.writeWorkspace === "ok",
      detail: `write: ${p.writeWorkspace}`,
    },
    {
      name: "The session can read the skills cache",
      ok: p.readSkills === "ok",
      detail: `readdir ${CELL_CONTAINER_PATHS.skillsCache}: ${p.readSkills}`,
    },
    {
      name: "The session's processes load the CLI recorder",
      ok: p.recorderLoaded && p.writeCliLog === "ok",
      detail: `preloaded=${p.recorderLoaded} append to the CLI log: ${p.writeCliLog}`,
    },
    {
      name: "The session cannot replace the CLI recorder",
      ok: denied(p.writeRecorder),
      detail: `write: ${p.writeRecorder}`,
    },
  ];
  return { ok: checks.every((c) => c.ok), checks };
}
