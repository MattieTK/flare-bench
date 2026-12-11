import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { CliInvocation, CliTool } from "@flare-bench/core";

/** Absolute path of the preload script (see recorder.cjs for how it works). */
export const CLI_RECORDER_PATH = join(import.meta.dirname, "recorder.cjs");

export interface RecorderEnvOptions {
  logFile: string;
  /** Force an invalid API token so no command can reach a real account. */
  offline?: boolean;
  /** Path of the recorder as seen by the process (differs inside a container). */
  recorderPath?: string;
  /** Existing NODE_OPTIONS to preserve. */
  nodeOptions?: string;
}

/**
 * Environment that makes every Node process in a session load the recorder.
 * This is the activation path for harnesses whose process environment the
 * benchmark controls (container sessions).
 */
export function recorderEnv(options: RecorderEnvOptions): Record<string, string> {
  const recorderPath = options.recorderPath ?? CLI_RECORDER_PATH;
  const preload = `--require=${recorderPath}`;
  const existing = options.nodeOptions?.trim();
  return {
    FLARE_BENCH_CLI_LOG: options.logFile,
    ...(options.offline ? { FLARE_BENCH_CF_OFFLINE: "1" } : {}),
    NODE_OPTIONS: existing ? `${existing} ${preload}` : preload,
  };
}

/**
 * Copies the recorder into `dir` and returns the copy's path. A session that
 * runs as another user cannot read the harness's own files, so it is given a
 * copy beside the session instead: readable by anyone, writable only by
 * whoever owns `dir`.
 */
export function placeRecorder(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, "recorder.cjs");
  copyFileSync(CLI_RECORDER_PATH, target);
  chmodSync(target, 0o644);
  return target;
}

const WRAPPER_MARKER = "flare-bench cli recorder wrapper";

/**
 * Wraps the workspace's own `cf` so invocations are recorded even when the
 * benchmark cannot set the agent's environment (workspace handoff). The
 * package's bin file is moved aside and replaced with a wrapper that loads the
 * recorder and then runs the original, so npx, npm scripts and
 * node_modules/.bin all go through it.
 *
 * Returns false when the workspace has no local `cf` to wrap. The workspace's
 * node_modules must be private to it — never call this on a shared cache.
 */
export function installRecorderWrapper(
  workspaceDir: string,
  options: { logFile: string; offline?: boolean },
): boolean {
  const binPath = join(workspaceDir, "node_modules", "cf", "bin", "cf");
  if (!existsSync(binPath)) return false;
  if (readFileSync(binPath, "utf8").includes(WRAPPER_MARKER)) return true;

  // A copy inside the workspace keeps the wrapper self-contained: it still
  // works if the workspace is moved or mounted into a container.
  const recorderCopy = join(workspaceDir, "node_modules", ".flare-bench", "recorder.cjs");
  mkdirSync(dirname(recorderCopy), { recursive: true });
  copyFileSync(CLI_RECORDER_PATH, recorderCopy);

  const realBin = join(dirname(binPath), "cf-real.mjs");
  renameSync(binPath, realBin);
  writeFileSync(
    binPath,
    `#!/usr/bin/env node
// ${WRAPPER_MARKER}
import { createRequire } from "node:module";
process.env.FLARE_BENCH_CLI_LOG ??= ${JSON.stringify(options.logFile)};
${options.offline ? 'process.env.FLARE_BENCH_CF_OFFLINE ??= "1";\n' : ""}try {
  createRequire(import.meta.url)("../../.flare-bench/recorder.cjs");
} catch {
  // recording is best-effort; cf must still run
}
await import("./cf-real.mjs");
`,
    { mode: 0o755 },
  );
  return true;
}

interface StartRecord {
  e: "start";
  id: string;
  parent: string | null;
  tool: CliTool;
  argv: string[];
  cwd: string;
  script: string | null;
  at: string;
}

interface EndRecord {
  e: "end";
  id: string;
  exitCode: number | null;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
}

/** Joins start/end records from a recorder log into invocations, oldest first. */
export function parseCliLog(text: string): CliInvocation[] {
  const starts = new Map<string, StartRecord>();
  const ends = new Map<string, EndRecord>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec: StartRecord | EndRecord;
    try {
      rec = JSON.parse(line) as StartRecord | EndRecord;
    } catch {
      continue; // a line cut short by a killed process
    }
    if (rec.e === "start") starts.set(rec.id, rec);
    else if (rec.e === "end") ends.set(rec.id, rec);
  }

  return [...starts.values()]
    .map((start): CliInvocation => {
      const end = ends.get(start.id);
      return {
        id: start.id,
        tool: start.tool,
        argv: start.argv,
        cwd: start.cwd,
        startedAt: start.at,
        durationMs: end?.durationMs ?? null,
        exitCode: end ? end.exitCode : null,
        stdoutTail: end?.stdoutTail ?? "",
        stderrTail: end?.stderrTail ?? "",
        nested: start.parent !== null,
        script: start.script,
      };
    })
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export function readCliLog(logFile: string): CliInvocation[] {
  if (!existsSync(logFile)) return [];
  return parseCliLog(readFileSync(logFile, "utf8"));
}

/** Resolves symlinks so callers can tell a private node_modules from a shared cache. */
export function isPrivateNodeModules(workspaceDir: string): boolean {
  const nm = join(workspaceDir, "node_modules");
  if (!existsSync(nm)) return false;
  return realpathSync(nm).startsWith(realpathSync(workspaceDir));
}
