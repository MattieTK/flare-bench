import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import {
  auditArm,
  getHarnessSpec,
  UNREACHABLE_API_BASE_URL,
  type AgentBudget,
  type AgentTelemetry,
  type ArmAudit,
  type HarnessId,
  type ParsedTranscript,
} from "@flare-bench/core";
import { getHarnessAdapter, type HarnessAdapter } from "./adapters.ts";
import {
  armExpectationFor,
  installSkillsDirectory,
  resolveSkillsVariant,
  type ResolveSkillsOptions,
} from "./skills.ts";

/**
 * Host variables an agent session may inherit. Everything else is dropped:
 * the operator's shell carries tokens, the parent agent's session markers and
 * tool config that must not reach the agent under test.
 */
const BASE_ENV_ALLOWLIST = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TZ",
  "USER",
  "LOGNAME",
  "SHELL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
];

export interface HarnessSessionOptions {
  harness: HarnessId;
  model: string;
  /** Skills variant id (`none`, `cloudflare`, …). */
  skills: string;
  workspaceDir: string;
  /**
   * Directory outside the workspace for the session's private home, transcript
   * and stderr. The agent is never told about it.
   */
  sessionDir: string;
  prompt: string;
  budget: AgentBudget;
  /** Extra variables for the session and everything it spawns (CLI recorder). */
  env?: Record<string, string>;
  skillsOptions: ResolveSkillsOptions;
  /**
   * `auto` picks `home` when credentials are available in the environment and
   * falls back to `flags` (operator's stored login) when the adapter allows it.
   */
  isolation?: "auto" | "home" | "flags";
  /** Executable override (absolute path or a name on PATH). */
  bin?: string;
  /** Time between the polite interrupt and the hard kill at the wall budget. */
  graceMs?: number;
  /** Host environment to draw from; defaults to `process.env`. */
  hostEnv?: NodeJS.ProcessEnv;
  /**
   * Run the harness as this user instead of the current one. For a runner
   * that is root inside a cell container: the session then cannot read the
   * harness's own files (graders, reference solutions). Needs `setpriv` and
   * the SETUID, SETGID and CHOWN capabilities, and a private home.
   */
  runAs?: string;
  /** `off` asks the harness to leave its web tools out (see `HarnessCommandRequest.webTools`). */
  webTools?: "on" | "off";
}

export interface HarnessSessionResult {
  telemetry: AgentTelemetry;
  parsed: ParsedTranscript;
  /** Whether the session ran in the skills arm it was assigned. */
  audit: ArmAudit;
  /** False when the cell must not be scored (arm contaminated or plugin missing). */
  valid: boolean;
  isolation: "home" | "flags";
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  transcriptFile: string;
  stderrFile: string;
  /** The command with the prompt replaced by a placeholder. */
  argv: string[];
  bundles: Array<{ id: string; ref: string | null; verified: boolean }>;
  warnings: string[];
}

function resolveBin(bin: string, pathVar: string | undefined): string | null {
  if (isAbsolute(bin)) return existsSync(bin) ? bin : null;
  for (const dir of (pathVar ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, bin);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const USER_NAME = /^[a-z_][a-z0-9_-]*$/;

/**
 * The process to start for a session: the harness itself, or the harness
 * under `setpriv` as another user. `--init-groups` matters: without it the
 * session would keep root's supplementary groups and with them group access
 * to root's files.
 */
export function sessionSpawnCommand(
  bin: string,
  args: string[],
  runAs?: string,
): { file: string; args: string[] } {
  if (!runAs) return { file: bin, args };
  if (!USER_NAME.test(runAs)) throw new Error(`Not a user name: ${JSON.stringify(runAs)}`);
  return {
    file: "setpriv",
    args: ["--reuid", runAs, "--regid", runAs, "--init-groups", "--no-new-privs", "--", bin, ...args],
  };
}

/** Gives a path, and everything under it, to a user and that user's login group. */
function giveTo(user: string, path: string): void {
  const res = spawnSync("chown", ["-R", `${user}:`, path], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`Could not give ${path} to ${user}: ${(res.stderr || res.error?.message || "").trim()}`);
  }
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // group already gone
  }
}

function chooseIsolation(
  adapter: HarnessAdapter,
  requested: HarnessSessionOptions["isolation"],
  hasEnvAuth: boolean,
): "home" | "flags" {
  const want = requested ?? "auto";
  if (want !== "auto") {
    if (!adapter.isolationModes.includes(want)) {
      throw new Error(
        `${adapter.id} cannot guarantee a clean arm with isolation="${want}" (supported: ${adapter.isolationModes.join(", ")})`,
      );
    }
    return want;
  }
  if (hasEnvAuth || !adapter.isolationModes.includes("flags")) return "home";
  return "flags";
}

/** Reports the harness CLI's version, or null if it cannot be run. */
export function probeHarnessVersion(bin: string): string | null {
  const proc = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 15_000 });
  if (proc.status !== 0) return null;
  const m = `${proc.stdout}`.match(/\d+\.\d+\.\d+[\w.-]*/);
  return m ? m[0] : null;
}

/**
 * Runs one headless agent session and returns its normalized telemetry.
 *
 * The session gets a scrubbed environment, a private home, and a wall-clock
 * budget enforced from outside: at the limit the whole process group receives
 * SIGINT (so the harness can still write its final result) and, after a grace
 * period, SIGKILL. Whatever the session started is killed when it ends, so a
 * dev server left running by one cell cannot hold ports for the next.
 */
export async function runHarnessSession(
  options: HarnessSessionOptions,
): Promise<HarnessSessionResult> {
  const adapter = getHarnessAdapter(options.harness);
  if (!adapter) {
    const spec = getHarnessSpec(options.harness);
    throw new Error(
      `No CLI adapter for harness "${options.harness}"${spec ? ` (${spec.kind}, ${spec.status})` : ""}`,
    );
  }
  const hostEnv = options.hostEnv ?? process.env;
  const warnings: string[] = [];

  const auth: Record<string, string> = {};
  for (const key of adapter.authEnv) {
    const value = hostEnv[key];
    if (value) auth[key] = value;
  }
  for (const [target, source] of Object.entries(adapter.authAliases ?? {})) {
    if (!auth[target] && auth[source]) auth[target] = auth[source];
  }
  const hasEnvAuth = Object.keys(auth).some((k) => !k.endsWith("_BASE_URL"));
  const isolation = chooseIsolation(
    adapter,
    options.runAs ? "home" : options.isolation,
    hasEnvAuth,
  );
  if (isolation === "home" && !hasEnvAuth) {
    warnings.push(
      `No credentials in the environment (${adapter.authEnv.join(", ")}): the session will fail to authenticate in a private home.`,
    );
  }
  if (isolation === "flags") {
    warnings.push(
      "Isolation relies on harness flags with the operator's home; the session-start audit is the only evidence the arm is clean.",
    );
  }

  const bin = resolveBin(options.bin ?? adapter.bin, hostEnv.PATH);
  if (!bin) {
    throw new Error(
      `Harness executable "${options.bin ?? adapter.bin}" not found (install ${adapter.npmPackage})`,
    );
  }

  const homeDir = join(options.sessionDir, "home");
  mkdirSync(homeDir, { recursive: true });
  const transcriptFile = join(options.sessionDir, "transcript.jsonl");
  const stderrFile = join(options.sessionDir, "stderr.log");

  const bundles = resolveSkillsVariant(options.skills, options.skillsOptions);
  for (const b of bundles) {
    if (!b.verified) {
      warnings.push(
        `Skills bundle ${b.source.id} is at ${b.ref ?? "an unknown commit"}, not the pinned ${b.source.ref.slice(0, 12)}.`,
      );
    }
  }

  const command = adapter.buildCommand({
    prompt: options.prompt,
    model: options.model,
    bundles,
    budget: options.budget,
    homeDir,
    isolation,
    ...(options.webTools ? { webTools: options.webTools } : {}),
  });
  for (const install of command.installs) {
    installSkillsDirectory(install.bundle, install.targetDir);
  }

  const env: Record<string, string> = {};
  for (const key of BASE_ENV_ALLOWLIST) {
    const value = hostEnv[key];
    if (value) env[key] = value;
  }
  env.HOME = isolation === "home" ? homeDir : (hostEnv.HOME ?? homeDir);
  Object.assign(env, {
    CI: "true",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    // `cf` keeps its login under XDG_CONFIG_HOME. Pointing it at the private
    // home hides the operator's Cloudflare credentials in both isolation
    // modes; the CLI recorder's invalid token is the second layer.
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    CLOUDFLARE_API_BASE_URL: UNREACHABLE_API_BASE_URL,
    // Benchmark sessions must not feed the CLI's product telemetry.
    CF_SEND_TELEMETRY: "false",
    WRANGLER_SEND_METRICS: "false",
    DO_NOT_TRACK: "1",
  });
  Object.assign(env, auth, command.env, options.env ?? {});

  if (options.runAs) {
    env.USER = options.runAs;
    env.LOGNAME = options.runAs;
    // The session owns its workspace and home, and the log its `cf` writes
    // to. Nothing else in the cell is its to change.
    giveTo(options.runAs, options.workspaceDir);
    giveTo(options.runAs, homeDir);
    const cliLog = env.FLARE_BENCH_CLI_LOG;
    if (cliLog) {
      closeSync(openSync(cliLog, "a"));
      giveTo(options.runAs, cliLog);
    }
  }
  const launch = sessionSpawnCommand(bin, command.args, options.runAs);

  const argv = [bin, ...command.args];
  argv[command.promptArgIndex + 1] = "<prompt>";
  writeFileSync(
    join(options.sessionDir, "command.json"),
    JSON.stringify(
      {
        argv,
        cwd: options.workspaceDir,
        isolation,
        ...(options.runAs ? { runAs: options.runAs } : {}),
        ...(options.webTools ? { webTools: options.webTools } : {}),
        env: Object.keys(env).sort(),
        bundles: bundles.map((b) => ({ id: b.source.id, ref: b.ref })),
      },
      null,
      2,
    ),
  );

  const outFd = openSync(transcriptFile, "w");
  const errFd = openSync(stderrFile, "w");
  const startedAt = Date.now();
  let timedOut = false;

  const { exitCode, signal } = await new Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    const child = spawn(launch.file, launch.args, {
      cwd: options.workspaceDir,
      env,
      detached: true,
      stdio: ["ignore", outFd, errFd],
    });
    const pid = child.pid;
    let hardKill: NodeJS.Timeout | undefined;
    const wall = setTimeout(() => {
      timedOut = true;
      if (pid) killGroup(pid, "SIGINT");
      hardKill = setTimeout(() => {
        if (pid) killGroup(pid, "SIGKILL");
      }, options.graceMs ?? 20_000);
    }, options.budget.maxWallMs);

    child.once("error", (err) => {
      clearTimeout(wall);
      clearTimeout(hardKill);
      reject(err);
    });
    child.once("close", (code, sig) => {
      clearTimeout(wall);
      clearTimeout(hardKill);
      // Reap anything the agent left behind in its process group.
      if (pid) killGroup(pid, "SIGKILL");
      resolve({ exitCode: code, signal: sig });
    });
  }).finally(() => {
    closeSync(outFd);
    closeSync(errFd);
  });

  const wallMs = Date.now() - startedAt;
  const parsed = adapter.parseTranscript(readFileSync(transcriptFile, "utf8"), {
    wallMs,
    timedOut,
    exitCode,
    model: options.model,
  });

  const telemetry = { ...parsed.telemetry };
  if (!telemetry.harnessVersion) {
    const version = probeHarnessVersion(bin);
    if (version) telemetry.harnessVersion = version;
  }
  if (telemetry.exit === "error" && !parsed.session.hasInit) {
    const stderrTail = readFileSync(stderrFile, "utf8").trim().slice(-400);
    if (stderrTail) {
      telemetry.errorMessage = `${telemetry.errorMessage ?? "Harness failed"} — stderr: ${stderrTail}`;
    }
  }

  const audit = auditArm(parsed.session, armExpectationFor(bundles));
  return {
    telemetry,
    parsed,
    audit,
    valid: audit.ok,
    isolation,
    exitCode,
    signal,
    timedOut,
    transcriptFile,
    stderrFile,
    argv,
    bundles: bundles.map((b) => ({
      id: b.source.id,
      ref: b.ref,
      verified: b.verified,
    })),
    warnings: [...warnings, ...parsed.warnings],
  };
}
