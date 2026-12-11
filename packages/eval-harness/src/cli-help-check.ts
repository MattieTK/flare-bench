import { spawn } from "node:child_process";
import {
  baseArgv,
  classifyProbe,
  errorMessage,
  flagProbes,
  parseHelp,
  requiredByMessage,
  whyNotTried,
  type CommandResult,
  type FlagResult,
  type HelpCheckReport,
  type HelpFlag,
  type ParsedHelp,
  type RunOutput,
  type UnmarkedRequired,
} from "@flare-bench/core";
import { hostSandboxEnv } from "./sandbox.ts";

/** How many flags a command may turn out to need before the check gives up on it. */
const MOST_UNMARKED = 6;

/** Runs the CLI with these arguments and returns what it printed. */
export type CliRun = (argv: string[]) => Promise<RunOutput>;

export interface HelpCheckOptions {
  /** Commands to start from, each as its words: "dev", "workers types", "d1". */
  roots: string[];
  /** How many levels of subcommand to follow below a root. */
  maxDepth?: number;
  /** Runs at once. */
  concurrency?: number;
  cli?: string;
  version?: string | null;
}

async function pooled<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

async function checkFlag(run: CliRun, help: ParsedHelp, flag: HelpFlag, argv: string[]): Promise<FlagResult> {
  const command = help.path.join(" ");
  const result = (verdict: FlagResult["verdict"], message: string | null, needs: string | null): FlagResult => ({
    command,
    flag: flag.name,
    section: flag.section,
    verdict,
    message,
    needs,
    argv,
  });
  const answer = classifyProbe(flag, await run(argv));
  if (answer.kind === "accepted") return result("accepted", null, null);
  if (answer.kind === "refused") return result("refused", answer.message, null);
  if (answer.kind === "other") return result("untold", answer.message, null);
  // It wants another flag beside it. Whether it can be used at all is whether the command takes that one.
  const other = help.flags.find((f) => f.name === answer.other);
  const beside = [...argv, ...(other && other.type !== "boolean" ? [`--${answer.other}`, "x"] : [`--${answer.other}`])];
  const again = await run(beside);
  if (again.exitCode === 0) return result("conditional", answer.message, answer.other);
  const said = errorMessage(again.output);
  // The same words that refuse a flag tried alone refuse it here.
  const refused = other !== undefined && classifyProbe(other, again).kind === "refused";
  return refused ? result("unusable", `${answer.message} ${said}`, answer.other) : result("untold", said, answer.other);
}

/**
 * Walks the commands under each root, and for every one that can be tried
 * runs it once with each flag its help lists. `run` is the only thing that
 * touches the CLI, and every run it is given carries `--dry-run` or `--help`.
 */
export async function checkHelp(run: CliRun, options: HelpCheckOptions): Promise<HelpCheckReport> {
  const maxDepth = options.maxDepth ?? 3;
  const concurrency = options.concurrency ?? 8;
  const commands: CommandResult[] = [];
  const seen = new Set<string>();

  const visit = async (path: string[], depth: number): Promise<void> => {
    const name = path.join(" ");
    if (seen.has(name)) return;
    seen.add(name);
    const help = parseHelp((await run([...path, "--help"])).output);
    // A command that is not there prints its parent's help, or none.
    if (!help.usage || help.path.join(" ") !== name) {
      commands.push({ command: name, notTried: "its help could not be read", flags: [], unmarkedRequired: [], wrappedNames: [] });
      return;
    }
    const why = whyNotTried(help);
    if (help.commands.length) {
      commands.push({ command: name, notTried: why, flags: [], unmarkedRequired: [], wrappedNames: [] });
      if (depth < maxDepth) await pooled(help.commands, concurrency, (child) => visit(child, depth + 1));
      return;
    }
    if (why) {
      commands.push({ command: name, notTried: why, flags: [], unmarkedRequired: [], wrappedNames: [] });
      return;
    }
    // The command has to parse with nothing added, or no flag can be told
    // apart from that. When it says a flag is required that its help did not
    // mark, that is a finding, and the flag joins every later run.
    const wrappedNames = help.flags.filter((f) => f.wrapped).map((f) => f.name);
    const also: Array<{ name: string; choices: string[] }> = [];
    const unmarkedRequired: UnmarkedRequired[] = [];
    let argv = baseArgv(help);
    let base = await run(argv);
    while (base.exitCode !== 0 && also.length < MOST_UNMARKED) {
      const message = errorMessage(base.output);
      const wanted = requiredByMessage(message);
      if (!wanted || also.some((a) => a.name === wanted.name)) break;
      const listed = help.flags.find((f) => f.name === wanted.name);
      if (!listed?.required) {
        unmarkedRequired.push({ command: name, flag: wanted.name, listed: listed !== undefined, message });
      }
      also.push(wanted);
      argv = baseArgv(help, also);
      base = await run(argv);
    }
    if (base.exitCode !== 0) {
      commands.push({
        command: name,
        notTried: `it does not run as it stands: ${errorMessage(base.output)}`,
        flags: [],
        unmarkedRequired,
        wrappedNames,
      });
      return;
    }
    const flags = await pooled(flagProbes(help, argv), concurrency, (p) => checkFlag(run, help, p.flag, p.argv));
    commands.push({ command: name, notTried: null, flags, unmarkedRequired, wrappedNames });
  };

  for (const root of options.roots) await visit(root.trim().split(/\s+/), 0);
  commands.sort((a, b) => a.command.localeCompare(b.command));
  return { cli: options.cli ?? "cf", version: options.version ?? null, roots: options.roots, commands };
}

export interface HostCliOptions {
  /** The CLI's executable. */
  bin: string;
  /** A project directory to run in: commands that read a project need one. */
  cwd: string;
  timeoutMs?: number;
}

/**
 * Runs the CLI on this machine, cut off from any Cloudflare account: an
 * empty config directory and an API address nothing listens on. It refuses
 * to run anything that is not a request for help or a dry run.
 */
export function hostCliRun(options: HostCliOptions): CliRun {
  const env = hostSandboxEnv();
  return (argv) => {
    if (!argv.includes("--help") && !argv.includes("--dry-run") && !argv.includes("--version")) {
      return Promise.reject(new Error(`refusing to run without --dry-run: ${argv.join(" ")}`));
    }
    return new Promise((resolve) => {
      const child = spawn(options.bin, argv, { cwd: options.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (d: Buffer) => (output += d.toString()));
      child.stderr.on("data", (d: Buffer) => (output += d.toString()));
      const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 30_000);
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ exitCode: null, output: String(err) });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code, output });
      });
    });
  };
}
