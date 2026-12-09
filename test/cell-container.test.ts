import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CELL_AGENT_USER,
  CELL_CONTAINER_PATHS,
  CELL_IMAGE_PINS,
  CELL_OVERHEAD_MS,
  CELL_RUNNER_CAPABILITIES,
  DEFAULT_CELL_LIMITS,
  cellImageTag,
  containerDeadlineMs,
  containerName,
  dockerBuildArgs,
  dockerRunArgs,
  harnessPackages,
  type CellContainerRun,
  type CellResult,
  type ExperimentCell,
} from "@flare-bench/core";
import {
  assembleCellImageContext,
  cellImageContextDigest,
  cellImageContextFiles,
  containerCellRunner,
  ensureCellImage,
  taskDepsManifest,
  type DockerExec,
} from "../packages/eval-harness/src/cell-container.ts";
import { cellPaths, exportCell, runMatrix } from "../packages/eval-harness/src/cells.ts";
import { CLI_RECORDER_PATH, placeRecorder, recorderEnv } from "../packages/eval-harness/src/cli-recorder/index.ts";
import { sessionSpawnCommand } from "../packages/eval-harness/src/harnesses/session.ts";
import { depsFingerprint } from "../packages/eval-harness/src/runner.ts";
import { TASK_MODULES } from "../packages/eval-harness/src/tasks/registry.ts";

const REPO_ROOT = join(__dirname, "..");

const scratch: string[] = [];
function tmp(prefix = "cell-container-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function run(overrides: Partial<CellContainerRun> = {}): CellContainerRun {
  return {
    image: "flare-bench-cell:abc",
    name: "fb-test",
    cellId: "edge-rate-ledger~claude-code~claude-sonnet-5-5~none~t1",
    outDir: "/host/work/cell",
    planFile: "/host/plan.json",
    limits: DEFAULT_CELL_LIMITS,
    network: "bridge",
    passEnv: [],
    ...overrides,
  };
}

/** Values of a repeated flag, in order. */
function flag(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length - 1; i++) if (args[i] === name) out.push(args[i + 1]);
  return out;
}

function cell(overrides: Partial<ExperimentCell> = {}): ExperimentCell {
  return {
    taskId: "edge-rate-ledger",
    harness: "claude-code",
    model: "claude-sonnet-5-5",
    skills: "none",
    id: "edge-rate-ledger~claude-code~claude-sonnet-5-5~none~t1",
    matrixId: "m1",
    trial: 1,
    budget: { maxWallMs: 60_000 },
    ...overrides,
  };
}

describe("dockerRunArgs", () => {
  it("drops every capability except the ones the in-container runner needs", () => {
    const args = dockerRunArgs(run());
    expect(flag(args, "--cap-drop")).toEqual(["ALL"]);
    expect(flag(args, "--cap-add")).toEqual([...CELL_RUNNER_CAPABILITIES]);
    expect(flag(args, "--security-opt")).toEqual(["no-new-privileges"]);
    for (const dangerous of ["SYS_ADMIN", "NET_ADMIN", "NET_RAW", "SYS_PTRACE", "MKNOD"]) {
      expect(args).not.toContain(dangerous);
    }
    expect(args).not.toContain("--privileged");
  });

  it("fixes CPU, memory, swap and process count", () => {
    const args = dockerRunArgs(run({ limits: { cpus: 2, memoryMb: 4096, pidsLimit: 512 } }));
    expect(flag(args, "--cpus")).toEqual(["2"]);
    expect(flag(args, "--memory")).toEqual(["4096m"]);
    // Equal to the memory limit: no swap on top.
    expect(flag(args, "--memory-swap")).toEqual(["4096m"]);
    expect(flag(args, "--pids-limit")).toEqual(["512"]);
  });

  it("mounts the plan read-only, one export directory, and nothing else of the host", () => {
    const mounts = flag(dockerRunArgs(run()), "--volume");
    expect(mounts).toEqual([
      `/host/plan.json:${CELL_CONTAINER_PATHS.plan}:ro`,
      `/host/work/cell:${CELL_CONTAINER_PATHS.out}`,
    ]);
    expect(dockerRunArgs(run())).not.toContain("--mount");
    expect(dockerRunArgs(run())).not.toContain("-v");
  });

  it("mounts the skills cache read-only where the agent can read it, and tells the runner", () => {
    const args = dockerRunArgs(run({ skillsCacheDir: "/host/skills" }));
    expect(flag(args, "--volume")).toContain(`/host/skills:${CELL_CONTAINER_PATHS.skillsCache}:ro`);
    expect(flag(args, "--cache-dir")).toEqual([CELL_CONTAINER_PATHS.skillsCache]);
    // Outside the root-only directories: skills are for the agent.
    expect(CELL_CONTAINER_PATHS.skillsCache.startsWith(CELL_CONTAINER_PATHS.host)).toBe(false);
    expect(CELL_CONTAINER_PATHS.skillsCache.startsWith(CELL_CONTAINER_PATHS.repo)).toBe(false);
    expect(flag(dockerRunArgs(run()), "--cache-dir")).toEqual([]);
  });

  it("keeps the plan and the export directory where only root can look", () => {
    expect(CELL_CONTAINER_PATHS.plan.startsWith(`${CELL_CONTAINER_PATHS.host}/`)).toBe(true);
    expect(CELL_CONTAINER_PATHS.out.startsWith(`${CELL_CONTAINER_PATHS.host}/`)).toBe(true);
  });

  it("passes credentials by name, never by value", () => {
    const args = dockerRunArgs(run({ passEnv: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY"] }));
    expect(flag(args, "--env")).toEqual(["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]);
    for (const a of flag(args, "--env")) expect(a).not.toContain("=");
    expect(args).not.toContain("-e");
  });

  it("refuses anything that is not a variable name, so a value cannot be smuggled in", () => {
    expect(() => dockerRunArgs(run({ passEnv: ["ANTHROPIC_API_KEY=sk-live"] }))).toThrow(/variable name/);
    expect(() => dockerRunArgs(run({ passEnv: ["--privileged"] }))).toThrow(/variable name/);
  });

  it("refuses mount paths that would be read as extra mount options", () => {
    expect(() => dockerRunArgs(run({ outDir: "/tmp/a:/etc" }))).toThrow(/colon/);
    expect(() => dockerRunArgs(run({ mounts: [{ source: "/a", target: "/b:rw" }] }))).toThrow(/colon/);
    // A relative source would be taken for a named volume.
    expect(() => dockerRunArgs(run({ mounts: [{ source: "data", target: "/b" }] }))).toThrow(/absolute/);
  });

  it("makes extra mounts read-only unless asked otherwise", () => {
    const mounts = flag(
      dockerRunArgs(
        run({
          mounts: [
            { source: "/ca", target: "/usr/local/share/ca" },
            { source: "/scratch", target: "/scratch", readonly: false },
          ],
        }),
      ),
      "--volume",
    );
    expect(mounts).toContain("/ca:/usr/local/share/ca:ro");
    expect(mounts).toContain("/scratch:/scratch");
  });

  it("runs the cell as the agent user inside, on the container's own filesystem", () => {
    const args = dockerRunArgs(run({ innerArgs: ["--bin", "claude-code=/x"] }));
    const at = args.indexOf("flare-bench-cell:abc");
    expect(args.slice(at + 1)).toEqual([
      "flare-bench",
      "matrix",
      "run-cell",
      "--plan",
      CELL_CONTAINER_PATHS.plan,
      "--cell",
      "edge-rate-ledger~claude-code~claude-sonnet-5-5~none~t1",
      "--work",
      CELL_CONTAINER_PATHS.work,
      "--export",
      CELL_CONTAINER_PATHS.out,
      "--run-as",
      CELL_AGENT_USER,
      "--bin",
      "claude-code=/x",
    ]);
    // No --user: the runner starts as root to drop to the agent user itself.
    expect(args).not.toContain("--user");
  });

  it("removes the container when it exits and reaps what it leaves", () => {
    const args = dockerRunArgs(run());
    expect(args).toContain("--rm");
    expect(args).toContain("--init");
  });

  it("rejects limits Docker would silently reinterpret", () => {
    expect(() => dockerRunArgs(run({ limits: { cpus: 0, memoryMb: 4096, pidsLimit: 1 } }))).toThrow(/cpus/);
    expect(() => dockerRunArgs(run({ limits: { cpus: 2, memoryMb: 4, pidsLimit: 1 } }))).toThrow(/memoryMb/);
  });

  it("can run another command under the same flags (the isolation self-check)", () => {
    const args = dockerRunArgs(run({ command: ["flare-bench", "matrix", "check-isolation"] }));
    const at = args.indexOf("flare-bench-cell:abc");
    expect(args.slice(at + 1)).toEqual(["flare-bench", "matrix", "check-isolation"]);
    expect(flag(args, "--cap-drop")).toEqual(["ALL"]);
  });
});

describe("containerName", () => {
  it("is a name Docker accepts, whatever the cell id contains", () => {
    const name = containerName("pilot 4", "edge-rate-ledger~claude-code~claude-sonnet-5-5~none~t1", "0123456789abcdef");
    expect(name).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
    expect(name).toContain("edge-rate-ledger");
    expect(name.endsWith("-0123456789")).toBe(true);
  });

  it("stays unique when long ids share a prefix", () => {
    const long = "x".repeat(200);
    const a = containerName("m", `${long}~a`, "aaaaaaaaaaaa");
    const b = containerName("m", `${long}~b`, "bbbbbbbbbbbb");
    expect(a).not.toBe(b);
    expect(a.length).toBeLessThan(110);
  });
});

describe("the cell image", () => {
  it("pins every tool to an exact version", () => {
    expect(CELL_IMAGE_PINS.tsx).toMatch(/^\d+\.\d+\.\d+$/);
    for (const spec of Object.values(CELL_IMAGE_PINS.harnesses)) {
      expect(spec).toMatch(/@\d+\.\d+\.\d+$/);
    }
  });

  it("installs the pinned CLIs it is asked for, in a stable order", () => {
    expect(harnessPackages(["codex", "claude-code"])).toEqual([
      CELL_IMAGE_PINS.harnesses["claude-code"],
      CELL_IMAGE_PINS.harnesses.codex,
    ]);
    // Ordered by harness id, so the same set always gives the same build argument.
    const pins: Record<string, string> = CELL_IMAGE_PINS.harnesses;
    expect(harnessPackages()).toEqual(Object.keys(pins).sort().map((id) => pins[id]));
    expect(() => harnessPackages(["handoff"])).toThrow(/No pinned CLI/);
  });

  it("passes the pins to the build and nothing unpinned", () => {
    const args = dockerBuildArgs({ tag: "t", dockerfile: "/ctx/containers/cell/Dockerfile", contextDir: "/ctx" });
    const buildArgs = Object.fromEntries(flag(args, "--build-arg").map((a) => a.split(/=(.*)/s).slice(0, 2)));
    expect(buildArgs).toEqual({
      NODE_TAG: CELL_IMAGE_PINS.node,
      TSX_VERSION: CELL_IMAGE_PINS.tsx,
      HARNESS_PACKAGES: harnessPackages().join(" "),
    });
    expect(args.at(-1)).toBe("/ctx");
  });

  it("declares, in the Dockerfile, exactly the build arguments it is given", () => {
    const dockerfile = readFileSync(join(REPO_ROOT, "containers", "cell", "Dockerfile"), "utf8");
    const declared = [...new Set([...dockerfile.matchAll(/^ARG (\w+)$/gm)].map((m) => m[1]))].sort();
    expect(declared).toEqual(["HARNESS_PACKAGES", "NODE_TAG", "TSX_VERSION"]);
    // No default for any of them: the pins live in one place.
    expect(dockerfile).not.toMatch(/^ARG \w+=/m);
    // The harness and the host mounts are closed to everyone but root.
    expect(dockerfile).toMatch(/install -d -m 0700 \/host \/opt\/flare-bench/);
    expect(dockerfile).toMatch(/chmod 0700 \/opt\/flare-bench \/host/);
    expect(dockerfile).toMatch(new RegExp(`useradd .* ${CELL_AGENT_USER}\\b`));
  });

  it("tags by context digest, with the harness set when it is a subset", () => {
    const digest = "a".repeat(64);
    expect(cellImageTag(digest)).toBe(`flare-bench-cell:${"a".repeat(16)}`);
    expect(cellImageTag(digest, ["codex", "claude-code"])).toBe(
      `flare-bench-cell:${"a".repeat(16)}-claude-code.codex`,
    );
  });

  it("allows the agent's budget plus a fixed overhead before the host steps in", () => {
    expect(containerDeadlineMs({ maxWallMs: 30 * 60_000 })).toBe(30 * 60_000 + CELL_OVERHEAD_MS);
  });
});

describe("the image build context", () => {
  it("is the harness source and nothing installed, generated or private", () => {
    const files = cellImageContextFiles(REPO_ROOT);
    expect(files).toContain("pnpm-workspace.yaml");
    expect(files).not.toContain("pnpm-lock.yaml");
    expect(files).toContain("containers/cell/Dockerfile");
    expect(files).toContain("packages/eval-harness/src/cells.ts");
    expect(files).toContain("packages/eval-harness/src/tasks/edge-rate-ledger/grader.ts");
    expect(files.some((f) => f.includes("node_modules"))).toBe(false);
    expect(files.some((f) => f.startsWith(".flare-bench-work"))).toBe(false);
    expect(files.some((f) => f.startsWith(".git"))).toBe(false);
    expect(files.some((f) => f.startsWith("test/"))).toBe(false);
    expect(files.some((f) => /\.env(\.|$)/.test(f))).toBe(false);
    expect(files).toEqual(files.slice().sort());
  });

  it("has a stable digest that changes with any file in it", () => {
    const a = cellImageContextDigest(REPO_ROOT);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(cellImageContextDigest(REPO_ROOT)).toBe(a);

    // A copy of the context is a checkout with the same content.
    const copy = assembleCellImageContext(REPO_ROOT, tmp());
    rmSync(join(copy, "containers", "cell", "deps-manifest.json"));
    expect(cellImageContextDigest(copy)).toBe(a);
    const grader = join(copy, "packages", "eval-harness", "src", "tasks", "edge-rate-ledger", "grader.ts");
    writeFileSync(grader, `${readFileSync(grader, "utf8")}\n// changed\n`);
    expect(cellImageContextDigest(copy)).not.toBe(a);
  });

  it("carries a dependency manifest keyed the way the runner's install cache is", () => {
    const dir = assembleCellImageContext(REPO_ROOT, tmp());
    const manifest = JSON.parse(
      readFileSync(join(dir, "containers", "cell", "deps-manifest.json"), "utf8"),
    ) as ReturnType<typeof taskDepsManifest>;
    expect(manifest).toEqual(taskDepsManifest());
    expect(manifest.flatMap((e) => e.tasks).sort()).toEqual(Object.keys(TASK_MODULES).sort());
    for (const entry of manifest) {
      expect(depsFingerprint(entry.package)).toBe(entry.fingerprint);
      for (const taskId of entry.tasks) {
        const pkg = JSON.parse(readFileSync(join(TASK_MODULES[taskId].starterDir, "package.json"), "utf8"));
        expect(depsFingerprint(pkg)).toBe(entry.fingerprint);
      }
    }
  });
});

describe("ensureCellImage", () => {
  function recorder(existing: boolean): { exec: DockerExec; calls: string[][] } {
    const calls: string[][] = [];
    let built = existing;
    const exec: DockerExec = async (args) => {
      calls.push(args);
      if (args[0] === "build") {
        built = true;
        // The context must exist, complete, while Docker reads it.
        const contextDir = args.at(-1)!;
        expect(existsSync(join(contextDir, "containers", "cell", "deps-manifest.json"))).toBe(true);
        expect(existsSync(join(contextDir, "packages", "core", "src", "index.ts"))).toBe(true);
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (args[0] === "image") {
        return built
          ? { code: 0, stdout: "sha256:feed\n", stderr: "", timedOut: false }
          : { code: 1, stdout: "", stderr: "No such image", timedOut: false };
      }
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    };
    return { exec, calls };
  }

  it("reuses an image whose tag matches the checkout", async () => {
    const { exec, calls } = recorder(true);
    const image = await ensureCellImage({ repoRoot: REPO_ROOT, exec });
    expect(image.built).toBe(false);
    expect(image.imageId).toBe("sha256:feed");
    expect(image.tag).toBe(cellImageTag(cellImageContextDigest(REPO_ROOT)));
    expect(calls.map((c) => c[0])).toEqual(["image"]);
  });

  it("builds when the image is missing, from a temporary context it then removes", async () => {
    const { exec, calls } = recorder(false);
    const image = await ensureCellImage({ repoRoot: REPO_ROOT, exec, harnesses: ["claude-code"] });
    expect(image.built).toBe(true);
    expect(image.tag.endsWith("-claude-code")).toBe(true);
    const build = calls.find((c) => c[0] === "build")!;
    expect(existsSync(build.at(-1)!)).toBe(false);
    expect(flag(build, "--build-arg")).toContain(`HARNESS_PACKAGES=${CELL_IMAGE_PINS.harnesses["claude-code"]}`);
  });

  it("reports a failed build instead of running on a stale image", async () => {
    const exec: DockerExec = async (args) =>
      args[0] === "build"
        ? { code: 1, stdout: "", stderr: "npm ERR! 404", timedOut: false }
        : { code: 1, stdout: "", stderr: "", timedOut: false };
    await expect(ensureCellImage({ repoRoot: REPO_ROOT, exec })).rejects.toThrow(/docker build failed.*404/s);
  });
});

describe("containerCellRunner", () => {
  const image = { tag: "flare-bench-cell:test", imageId: "sha256:feed", built: false, contextDigest: "d" };

  function fakeResult(c: ExperimentCell): CellResult {
    return {
      cell: c,
      result: {
        id: `m1:${c.id}`,
        runId: "m1",
        taskId: c.taskId,
        status: "passed",
        score: { total: 91, correctness: 100, speed: 90, resourceEfficiency: 80, architecture: 100, grade: "A", gatedByCorrectness: false },
        checks: [],
      } as unknown as CellResult["result"],
      agent: null,
      startedAt: "2026-12-09T00:00:00.000Z",
      finishedAt: "2026-12-09T00:01:00.000Z",
      valid: true,
      artifactsDir: `/work/${c.id}`,
    };
  }

  /** A Docker that "runs" the cell by writing a result into the export mount. */
  function fakeDocker(write: boolean): { exec: DockerExec; runs: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> } {
    const runs: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const exec: DockerExec = async (args, options) => {
      if (args[0] !== "run") return { code: 0, stdout: "", stderr: "", timedOut: false };
      runs.push({ args, env: options?.env });
      const out = flag(args, "--volume")
        .find((m) => m.endsWith(`:${CELL_CONTAINER_PATHS.out}`))!
        .split(":")[0];
      // The container starts with an empty export directory.
      expect(existsSync(join(out, "result.json"))).toBe(false);
      if (write) {
        const c = cell();
        writeFileSync(join(out, "result.json"), JSON.stringify(fakeResult(c)));
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      return { code: 3, stdout: "", stderr: "run-cell failed: harness not installed", timedOut: false };
    };
    return { exec, runs };
  }

  it("runs the cell in a container and brings back a result that says so", async () => {
    const workRoot = tmp();
    const planFile = join(tmp(), "plan.json");
    writeFileSync(planFile, "{}");
    const { exec, runs } = fakeDocker(true);
    const runner = containerCellRunner({
      image,
      planFile,
      exec,
      limits: { cpus: 2 },
      hostEnv: { ANTHROPIC_API_KEY: "sk-secret-value", PATH: "/usr/bin", UNRELATED_TOKEN: "t" },
    });
    const outcome = await runner(cell(), { workRoot, skillsOptions: { cacheDir: tmp() } });
    expect(outcome.kind).toBe("graded");
    if (outcome.kind !== "graded") return;

    const paths = cellPaths(workRoot, cell().id);
    expect(outcome.result.artifactsDir).toBe(paths.root);
    expect(outcome.result.container).toMatchObject({
      image: "flare-bench-cell:test",
      imageId: "sha256:feed",
      limits: { ...DEFAULT_CELL_LIMITS, cpus: 2 },
      network: "bridge",
      pins: { node: CELL_IMAGE_PINS.node, harness: CELL_IMAGE_PINS.harnesses["claude-code"] },
    });
    // The provenance is in the file on disk too, which is what `collect` reads.
    expect((JSON.parse(readFileSync(paths.resultFile, "utf8")) as CellResult).container?.image).toBe(
      "flare-bench-cell:test",
    );

    const [{ args, env }] = runs;
    // The harness's credential goes in by name; nothing else of the host's does.
    expect(flag(args, "--env")).toEqual(["ANTHROPIC_API_KEY"]);
    expect(args.join(" ")).not.toContain("sk-secret-value");
    expect(env?.ANTHROPIC_API_KEY).toBe("sk-secret-value");
    expect(flag(args, "--volume").some((m) => m.includes(CELL_CONTAINER_PATHS.skillsCache))).toBe(false);
  });

  it("treats a container that leaves no result as a failure to retry, not a score", async () => {
    const workRoot = tmp();
    const planFile = join(tmp(), "plan.json");
    writeFileSync(planFile, "{}");
    const { exec } = fakeDocker(false);
    const runner = containerCellRunner({ image, planFile, exec, hostEnv: {} });
    const summary = await runMatrix([cell()], {
      workRoot,
      skillsOptions: { cacheDir: tmp() },
      runCell: runner,
    });
    expect(summary.results).toEqual([]);
    expect(summary.failed).toHaveLength(1);
    expect(summary.failed[0].error).toMatch(/exited 3 without a result.*harness not installed/s);
  });

  it("does not put a handoff cell in a container", async () => {
    const planFile = join(tmp(), "plan.json");
    writeFileSync(planFile, "{}");
    const { exec, runs } = fakeDocker(true);
    const runner = containerCellRunner({ image, planFile, exec, hostEnv: {} });
    await expect(
      runner(cell({ harness: "handoff" }), { workRoot: tmp(), skillsOptions: { cacheDir: tmp() } }),
    ).rejects.toThrow(/handoff/);
    expect(runs).toEqual([]);
  });

  it("refuses a mount source that does not exist rather than letting Docker create it", async () => {
    const planFile = join(tmp(), "plan.json");
    writeFileSync(planFile, "{}");
    const { exec, runs } = fakeDocker(true);
    const options = { workRoot: tmp(), skillsOptions: { cacheDir: tmp() } };
    const missing = join(tmp(), "not-here");
    await expect(
      containerCellRunner({ image, planFile, exec, hostEnv: {}, mounts: [{ source: missing, target: "/x" }] })(
        cell(),
        options,
      ),
    ).rejects.toThrow(/Nothing to mount/);
    await expect(
      containerCellRunner({ image, planFile: missing, exec, hostEnv: {} })(cell(), options),
    ).rejects.toThrow(/Nothing to mount/);
    expect(runs).toEqual([]);
  });

  it("clears a half-finished earlier attempt before the container starts", async () => {
    const workRoot = tmp();
    const planFile = join(tmp(), "plan.json");
    writeFileSync(planFile, "{}");
    const paths = cellPaths(workRoot, cell().id);
    mkdirSync(paths.root, { recursive: true });
    writeFileSync(join(paths.root, "stale.txt"), "left by an interrupted run");
    const { exec } = fakeDocker(true);
    await containerCellRunner({ image, planFile, exec, hostEnv: {} })(cell(), {
      workRoot,
      skillsOptions: { cacheDir: tmp() },
    });
    expect(existsSync(join(paths.root, "stale.txt"))).toBe(false);
  });
});

describe("exportCell", () => {
  it("copies the cell without installed dependencies or the grading copy", () => {
    const root = tmp();
    const cellRoot = join(root, "cell");
    for (const dir of ["workspace/src", "workspace/node_modules/.bin", "workspace/node_modules/cf", "grade/src", "session/home/.claude"]) {
      mkdirSync(join(cellRoot, dir), { recursive: true });
    }
    writeFileSync(join(cellRoot, "result.json"), "{}");
    writeFileSync(join(cellRoot, "cli.jsonl"), "");
    writeFileSync(join(cellRoot, "workspace/src/index.ts"), "export default {}");
    writeFileSync(join(cellRoot, "workspace/node_modules/cf/index.js"), "");
    writeFileSync(join(cellRoot, "grade/src/index.ts"), "");
    writeFileSync(join(cellRoot, "session/transcript.jsonl"), "{}");
    symlinkSync("../cf/index.js", join(cellRoot, "workspace/node_modules/.bin/cf"));

    const out = join(root, "out");
    expect(exportCell(cellRoot, out)).toBeGreaterThan(5);
    expect(existsSync(join(out, "result.json"))).toBe(true);
    expect(existsSync(join(out, "workspace/src/index.ts"))).toBe(true);
    expect(existsSync(join(out, "session/transcript.jsonl"))).toBe(true);
    expect(existsSync(join(out, "workspace/node_modules"))).toBe(false);
    expect(existsSync(join(out, "grade"))).toBe(false);
  });

  it("exports nothing, without failing, for a cell that never got a directory", () => {
    const root = tmp();
    expect(exportCell(join(root, "missing"), join(root, "out"))).toBe(0);
  });
});

describe("placeRecorder", () => {
  it("leaves a copy any user can load and only the owner can change", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "recorder-")), "session");
    const copy = placeRecorder(dir);
    expect(copy).toBe(join(dir, "recorder.cjs"));
    expect(readFileSync(copy, "utf8")).toBe(readFileSync(CLI_RECORDER_PATH, "utf8"));
    expect(statSync(copy).mode & 0o777).toBe(0o644);
    expect(recorderEnv({ logFile: "/log", recorderPath: copy }).NODE_OPTIONS).toBe(`--require=${copy}`);
  });
});

describe("sessionSpawnCommand", () => {
  it("starts the harness directly when no user is given", () => {
    expect(sessionSpawnCommand("/usr/bin/claude", ["-p", "hi"])).toEqual({ file: "/usr/bin/claude", args: ["-p", "hi"] });
  });

  it("drops to the agent user, its own groups only, with no way back", () => {
    const { file, args } = sessionSpawnCommand("/usr/bin/claude", ["-p", "hi"], "agent");
    expect(file).toBe("setpriv");
    expect(args).toEqual([
      "--reuid", "agent", "--regid", "agent", "--init-groups", "--no-new-privs", "--", "/usr/bin/claude", "-p", "hi",
    ]);
  });

  it("refuses a user name that could be read as an option", () => {
    expect(() => sessionSpawnCommand("claude", [], "--reuid=0")).toThrow(/user name/);
    expect(() => sessionSpawnCommand("claude", [], "root; rm")).toThrow(/user name/);
  });
});
