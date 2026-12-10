import { EGRESS_FIREWALL_CAPABILITY } from "./egress.ts";
import type { AgentBudget, HarnessId } from "./experiment.ts";

/**
 * One container per cell.
 *
 * Sessions that share a host interfere: in the pilot runs two took the same
 * port and tested against each other's server, and one stopped every other
 * cell's runtime with a process-name kill. They also inherit the operator's
 * machine: global agent instructions, installed skills, a logged-in `cf`.
 * A container gives each cell its own network, process table and filesystem,
 * a fixed toolchain, and a fixed share of CPU and memory so wall-clock time
 * means the same thing in every cell.
 *
 * This module is the pure half: what the image pins and what `docker run`
 * is asked for. Nothing here touches Docker.
 */

/**
 * Tool versions baked into the cell image. Changing any of them changes the
 * image tag, so results from two toolchains are never mixed under one image.
 */
export const CELL_IMAGE_PINS = {
  /** Base image tag. */
  node: "24-trixie-slim",
  tsx: "4.23.15",
  /** npm specs of the harness CLIs, by harness id. */
  harnesses: {
    "claude-code": "@anthropic-ai/claude-code@2.1.337",
    codex: "@openai/codex@0.175.0",
    "gemini-cli": "@google/gemini-cli@0.73.0",
  } satisfies Partial<Record<HarnessId, string>>,
} as const;

export const CELL_IMAGE_REPOSITORY = "flare-bench-cell";

/**
 * Where things live inside the image.
 *
 * The harness, with every grader and reference solution, is at `repo`, and
 * the host's mounts are under `host`. Both are readable by root only. The
 * agent runs as `agentUser`, so the answer key is in the image and out of its
 * reach. The skills cache is the exception: it is for the agent to read.
 */
export const CELL_CONTAINER_PATHS = {
  repo: "/opt/flare-bench",
  /** Scratch work root on the container's own filesystem. */
  work: "/work",
  host: "/host",
  /** Bind mount the finished cell is exported to. */
  out: "/host/out",
  plan: "/host/plan.json",
  skillsCache: "/skills-cache",
} as const;

/** The unprivileged user agent sessions run as inside the container. */
export const CELL_AGENT_USER = "agent";

/**
 * Capabilities the in-container runner keeps. It starts as root so that it
 * can hand the workspace to the agent user, start the session as that user,
 * read what the session wrote and stop what it left running. Everything else
 * is dropped, and the session itself runs with none.
 */
export const CELL_RUNNER_CAPABILITIES = [
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "KILL",
  "SETGID",
  "SETUID",
] as const;

export interface CellContainerLimits {
  cpus: number;
  memoryMb: number;
  pidsLimit: number;
}

/**
 * Enough for an agent CLI, a dev server and a build at once. Fixed rather
 * than "whatever the host has", so a cell run on a laptop and one run on a
 * build machine are given the same machine.
 */
export const DEFAULT_CELL_LIMITS: CellContainerLimits = {
  cpus: 4,
  memoryMb: 8192,
  pidsLimit: 4096,
};

/** Time allowed after the agent's budget for staging, builds and grading. */
export const CELL_OVERHEAD_MS = 15 * 60 * 1000;

/** When the host stops a container that has not finished on its own. */
export function containerDeadlineMs(budget: AgentBudget): number {
  return budget.maxWallMs + CELL_OVERHEAD_MS;
}

/** What a result records about the container it ran in. */
export interface ContainerProvenance {
  image: string;
  /** Content-addressed image id (`sha256:…`), the exact toolchain and harness code. */
  imageId: string | null;
  limits: CellContainerLimits;
  network: string;
  pins: {
    node: string;
    harness: string | null;
  };
  /** Wall-clock time from `docker run` to exit, including staging and grading. */
  containerMs: number;
}

/**
 * A container name Docker accepts (`[a-zA-Z0-9][a-zA-Z0-9_.-]*`), unique per
 * cell. Cell ids carry `~` and can be long, so the readable part is trimmed
 * and a hash of the full id keeps two cells from colliding.
 */
export function containerName(matrixId: string, cellId: string, hash: string): string {
  const clean = (s: string) => s.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  const readable = clean(`${matrixId}-${cellId}`).slice(0, 80);
  return `fb-${readable || "cell"}-${hash.slice(0, 10)}`;
}

export interface CellContainerRun {
  image: string;
  name: string;
  cellId: string;
  /** Host directory the finished cell is exported into. */
  outDir: string;
  /** Host path of the plan file. */
  planFile: string;
  /** Host skills cache, mounted read-only. Omit when the cell uses no skills. */
  skillsCacheDir?: string;
  limits: CellContainerLimits;
  /** Docker network: `bridge` (default), `none`, or a user-defined network. */
  network: string;
  /**
   * Names of host variables to hand to the container. Passed by name, so the
   * values come from the docker client's environment and never appear in the
   * argument list, the process table or anything this code logs.
   */
  passEnv: string[];
  /** Extra bind mounts (a corporate CA bundle, a stand-in harness under test). */
  mounts?: Array<{ source: string; target: string; readonly?: boolean }>;
  labels?: Record<string, string>;
  /** Passed through to the in-container `matrix run-cell`. */
  innerArgs?: string[];
  /** Run this instead of the cell (the image's isolation self-check). */
  command?: string[];
  /**
   * The cell confines its session's network to an allowlist. The runner then
   * keeps one capability more, `NET_ADMIN`, to install the packet filter.
   * The session itself still has none.
   */
  confinesEgress?: boolean;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The `docker run` argument list for one cell.
 *
 * The container keeps only the capabilities in `CELL_RUNNER_CAPABILITIES`,
 * cannot gain more, and sees three things from the host: the plan
 * (read-only), the skills cache (read-only) and one empty directory to export
 * its cell into. It does not see the repository, the operator's home, or any
 * other cell.
 */
export function dockerRunArgs(run: CellContainerRun): string[] {
  for (const name of run.passEnv) {
    if (!ENV_NAME.test(name)) {
      throw new Error(`Not an environment variable name: ${JSON.stringify(name)}`);
    }
  }
  if (!Number.isFinite(run.limits.cpus) || run.limits.cpus <= 0) {
    throw new Error(`cpus must be positive, got ${run.limits.cpus}`);
  }
  if (!Number.isInteger(run.limits.memoryMb) || run.limits.memoryMb < 512) {
    throw new Error(`memoryMb must be an integer of at least 512, got ${run.limits.memoryMb}`);
  }

  // `--volume` rather than `--mount`: Docker Desktop keeps answering "bind
  // source path does not exist" for a directory that was deleted and created
  // again (a re-run cell), and only `--volume` looks afresh. Its fields are
  // colon-separated, so a colon in a path would be read as another field.
  const volume = (source: string, target: string, readonly: boolean): string => {
    for (const path of [source, target]) {
      if (!path.startsWith("/") || path.includes(":")) {
        throw new Error(`Mount paths must be absolute and cannot contain a colon: ${path}`);
      }
    }
    return `${source}:${target}${readonly ? ":ro" : ""}`;
  };

  const args = [
    "run",
    "--rm",
    "--init",
    "--name",
    run.name,
    "--cap-drop",
    "ALL",
    ...CELL_RUNNER_CAPABILITIES.flatMap((cap) => ["--cap-add", cap]),
    ...(run.confinesEgress ? ["--cap-add", EGRESS_FIREWALL_CAPABILITY] : []),
    "--security-opt",
    "no-new-privileges",
    "--network",
    run.network,
    "--cpus",
    String(run.limits.cpus),
    "--memory",
    `${run.limits.memoryMb}m`,
    // No swap on top of the memory limit: a cell that needs more fails the
    // same way everywhere instead of slowing down on hosts that have swap.
    "--memory-swap",
    `${run.limits.memoryMb}m`,
    "--pids-limit",
    String(run.limits.pidsLimit),
    "--volume",
    volume(run.planFile, CELL_CONTAINER_PATHS.plan, true),
    "--volume",
    volume(run.outDir, CELL_CONTAINER_PATHS.out, false),
  ];
  if (run.skillsCacheDir) {
    args.push("--volume", volume(run.skillsCacheDir, CELL_CONTAINER_PATHS.skillsCache, true));
  }
  for (const m of run.mounts ?? []) {
    args.push("--volume", volume(m.source, m.target, m.readonly !== false));
  }
  for (const [key, value] of Object.entries(run.labels ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    args.push("--label", `${key}=${value}`);
  }
  for (const name of [...new Set(run.passEnv)].sort()) {
    args.push("--env", name);
  }
  if (run.command) {
    args.push(run.image, ...run.command);
    return args;
  }
  args.push(
    run.image,
    "flare-bench",
    "matrix",
    "run-cell",
    "--plan",
    CELL_CONTAINER_PATHS.plan,
    "--cell",
    run.cellId,
    "--work",
    CELL_CONTAINER_PATHS.work,
    "--export",
    CELL_CONTAINER_PATHS.out,
    "--run-as",
    CELL_AGENT_USER,
    ...(run.skillsCacheDir ? ["--cache-dir", CELL_CONTAINER_PATHS.skillsCache] : []),
    ...(run.innerArgs ?? []),
  );
  return args;
}

export interface CellImageBuild {
  tag: string;
  dockerfile: string;
  contextDir: string;
  /** Harness CLIs to install; defaults to every pinned one. */
  harnesses?: HarnessId[];
}

/** npm specs of the harness CLIs an image installs, in a stable order. */
export function harnessPackages(harnesses?: HarnessId[]): string[] {
  const pins = CELL_IMAGE_PINS.harnesses as Partial<Record<HarnessId, string>>;
  const ids = (harnesses ?? (Object.keys(pins) as HarnessId[])).slice().sort();
  const specs: string[] = [];
  for (const id of ids) {
    const spec = pins[id];
    if (!spec) throw new Error(`No pinned CLI package for harness "${id}"`);
    specs.push(spec);
  }
  return specs;
}

/** The `docker build` argument list for the cell image. */
export function dockerBuildArgs(build: CellImageBuild): string[] {
  return [
    "build",
    "--file",
    build.dockerfile,
    "--tag",
    build.tag,
    "--build-arg",
    `NODE_TAG=${CELL_IMAGE_PINS.node}`,
    "--build-arg",
    `TSX_VERSION=${CELL_IMAGE_PINS.tsx}`,
    "--build-arg",
    `HARNESS_PACKAGES=${harnessPackages(build.harnesses).join(" ")}`,
    build.contextDir,
  ];
}

/**
 * The image tag for a build context: the pins plus a digest of every file the
 * image is built from. Harness code is baked in, so a code change is a new
 * tag and a result's image always identifies the grader that produced it.
 */
export function cellImageTag(contextDigest: string, harnesses?: HarnessId[]): string {
  const flavour = harnesses && harnesses.length > 0 ? `-${harnesses.slice().sort().join(".")}` : "";
  return `${CELL_IMAGE_REPOSITORY}:${contextDigest.slice(0, 16)}${flavour}`;
}
