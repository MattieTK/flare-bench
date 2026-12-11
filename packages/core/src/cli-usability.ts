/**
 * CLI usability analysis.
 *
 * Input: the ordered list of `cf` / `wrangler` invocations an agent made during
 * a session (captured by the eval harness's CLI recorder). Output: a report on
 * how much friction the CLI caused — invented commands and flags, retries
 * before a command worked, commands that never worked, reaching for the old
 * CLI, and how the agent discovered syntax.
 *
 * This measures the CLI as much as the agent: aggregated over models, a command
 * that every agent gets wrong first time is a CLI/documentation finding.
 */

export type CliTool = "cf" | "wrangler" | "create-cloudflare";

export interface CliInvocation {
  id: string;
  tool: CliTool;
  argv: string[];
  cwd: string;
  startedAt: string;
  /** Null when the process was killed before it could report. */
  durationMs: number | null;
  exitCode: number | null;
  stdoutTail: string;
  stderrTail: string;
  /** True for a CLI process started by another recorded CLI process. */
  nested: boolean;
  /** npm lifecycle script the invocation ran under, e.g. "build". */
  script: string | null;
}

export type CliIntent = "help" | "discovery" | "action";

export type CliFailureClass =
  | "unknown-command"
  | "unknown-argument"
  | "usage"
  | "auth"
  | "network"
  | "config"
  | "build"
  | "other";

export interface ClassifiedInvocation extends CliInvocation {
  /** Command path without arguments, e.g. "d1 migrations apply". */
  command: string;
  intent: CliIntent;
  outcome: "ok" | "failed" | "terminated";
  failureClass: CliFailureClass | null;
}

const TOP_LEVEL_LEAVES = new Set([
  "build",
  "deploy",
  "dev",
  "init",
  "migrate",
  "complete",
  "self-update",
  "login",
  "logout",
  "whoami",
  "types",
  "tail",
  "publish",
]);

const VERBS = new Set([
  "create",
  "list",
  "delete",
  "get",
  "put",
  "apply",
  "update",
  "info",
  "execute",
  "export",
  "import",
  "deploy",
  "search",
  "check",
  "types",
  "add",
  "remove",
  "bulk",
  "send",
  "pull",
  "ack",
  "tail",
  "view",
  "status",
  "rollback",
  "upload",
  "login",
  "logout",
  "status",
]);

const WORD = /^[a-z][a-z0-9-]*$/;

/**
 * Reduces an argv to its command path. The CLI has a three-level tree
 * (`d1 migrations apply`), positionals after the path are resource names, and
 * there is no shipped command index to consult, so this walks leading
 * word-shaped tokens and stops at the first verb.
 */
export function normalizeCommand(argv: string[]): string {
  const words: string[] = [];
  for (const token of argv) {
    if (token === "--") break;
    if (token.startsWith("-")) {
      // A leading flag (e.g. `cf --help`) is the command; later flags end the path.
      if (words.length === 0) return token;
      break;
    }
    if (!WORD.test(token)) break;
    words.push(token);
    if (words.length === 1 && TOP_LEVEL_LEAVES.has(token)) break;
    if (words.length >= 2 && VERBS.has(token)) break;
    if (words.length === 3) break;
  }
  return words.join(" ") || "(none)";
}

function intentOf(tool: CliTool, argv: string[], command: string): CliIntent {
  if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    return "help";
  }
  if (argv.length === 0) return "help";
  if (tool === "cf") {
    if (/^(cli search|docs search|docs|schema)\b/.test(command)) {
      return "discovery";
    }
    if (argv[0] === "schema") return "discovery";
  }
  if (tool === "wrangler" && command === "docs") return "discovery";
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
    return "help";
  }
  return "action";
}

function classifyFailure(
  command: string,
  output: string,
): CliFailureClass {
  if (/Unknown command|Did you mean\b/i.test(output)) return "unknown-command";
  if (/Unknown arguments?:|Unknown option|unrecognized option/i.test(output)) {
    return "unknown-argument";
  }
  if (
    /Not enough non-option arguments|Missing required argument|Missing dependent arguments|Invalid values:|requires? (an|a|the) argument/i.test(
      output,
    )
  ) {
    return "usage";
  }
  if (
    /Authorization header|Authentication error|not logged in|cf auth login|Unauthorized|\b(401|403)\b|\[code: (10000|9106|6003|6111)\]/i.test(
      output,
    )
  ) {
    return "auth";
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|fetch failed|network/i.test(output)) {
    return "network";
  }
  if (/cloudflare\.config|wrangler\.(jsonc?|toml)|Invalid configuration|config(uration)? (file|error)/i.test(output)) {
    return "config";
  }
  if (/^(build|deploy|dev)$/.test(command)) return "build";
  return "other";
}

/**
 * Exit codes a shell reports for a process ended by a signal (128 + signal
 * number): SIGHUP, SIGINT, SIGKILL, SIGTERM. A dev server stopped this way was
 * stopped by whoever started it; that is how they are meant to end.
 */
export const SIGNAL_EXIT_CODES: ReadonlySet<number> = new Set([129, 130, 137, 143]);

/** How long a command must have run before being stopped to count as having worked. */
export const SERVED_MIN_MS = 3000;

/**
 * A long-running command that ran for a while and was then stopped did its
 * job: `cf dev` that failed once on a busy port, started on the next try and
 * was killed at the end has recovered, although it never exits 0.
 */
function servedUntilStopped(inv: ClassifiedInvocation): boolean {
  return inv.outcome === "terminated" && inv.durationMs !== null && inv.durationMs >= SERVED_MIN_MS;
}

export function classifyInvocation(inv: CliInvocation): ClassifiedInvocation {
  const command = normalizeCommand(inv.argv);
  const intent = intentOf(inv.tool, inv.argv, command);
  if (inv.exitCode === null || SIGNAL_EXIT_CODES.has(inv.exitCode)) {
    return { ...inv, command, intent, outcome: "terminated", failureClass: null };
  }
  if (inv.exitCode === 0) {
    return { ...inv, command, intent, outcome: "ok", failureClass: null };
  }
  return {
    ...inv,
    command,
    intent,
    outcome: "failed",
    failureClass: classifyFailure(
      command,
      `${inv.stderrTail}\n${inv.stdoutTail}`,
    ),
  };
}

export interface CliCommandStats {
  tool: CliTool;
  command: string;
  calls: number;
  failures: number;
  /** Failed calls before the first success; null if it never succeeded. */
  attemptsBeforeSuccess: number | null;
}

export interface CliUsabilityReport {
  invocations: number;
  byTool: Record<string, number>;
  actions: number;
  actionFailures: number;
  /** Null when the agent ran no action commands. */
  actionSuccessRate: number | null;
  /** Calls rejected as an unknown command or unknown flag: syntax the agent made up. */
  inventedSyntax: number;
  inventedExamples: string[];
  helpCalls: number;
  cliSearchCalls: number;
  docsSearchCalls: number;
  /** Whether the agent looked anything up before its first invented-syntax error. */
  discoveredBeforeGuessing: boolean | null;
  /** Calls to wrangler during the session — the pre-`cf` CLI models know from training. */
  wranglerCalls: number;
  /** Action commands that failed at least once and never succeeded. */
  unrecovered: string[];
  /** Total failed calls that preceded an eventual success of the same command. */
  retriesBeforeSuccess: number;
  buildRuns: number;
  /** Ms from session start to the first successful `cf build`; null if none. */
  firstGreenBuildMs: number | null;
  firstGreenDryRunMs: number | null;
  totalCliMs: number;
  /** 100 = no friction. A heuristic for ranking, always shown with its breakdown. */
  frictionScore: number;
  frictionPenalties: Record<string, number>;
  commands: CliCommandStats[];
}

const PENALTY = {
  inventedSyntax: { each: 8, cap: 40 },
  unrecovered: { each: 12, cap: 36 },
  wrangler: { each: 6, cap: 18 },
  retries: { each: 3, cap: 15 },
  helpChains: { each: 1, cap: 6, free: 3 },
} as const;

function isDryRunDeploy(inv: ClassifiedInvocation): boolean {
  return inv.command === "deploy" && inv.argv.includes("--dry-run");
}

/**
 * Builds the usability report for one session. `sessionStartedAt` anchors the
 * time-to-first-green metrics; it defaults to the first invocation.
 */
export function analyzeCliUsage(
  invocations: CliInvocation[],
  sessionStartedAt?: string,
): CliUsabilityReport {
  const top = invocations
    .filter((i) => !i.nested)
    .map(classifyInvocation)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));

  const startMs = sessionStartedAt
    ? Date.parse(sessionStartedAt)
    : top.length > 0
      ? Date.parse(top[0].startedAt)
      : 0;

  const byTool: Record<string, number> = {};
  for (const inv of top) byTool[inv.tool] = (byTool[inv.tool] ?? 0) + 1;

  const actions = top.filter((i) => i.intent === "action");
  // `cf dev` is normally killed by the agent, so a terminated run is not a failure.
  const actionFailures = actions.filter((i) => i.outcome === "failed");
  const settled = actions.filter((i) => i.outcome !== "terminated");

  const invented = top.filter(
    (i) =>
      i.failureClass === "unknown-command" ||
      i.failureClass === "unknown-argument",
  );
  const firstInvented = invented[0];
  const lookups = top.filter(
    (i) => i.intent === "help" || i.intent === "discovery",
  );

  const stats = new Map<string, CliCommandStats & { done: boolean }>();
  for (const inv of actions) {
    const key = `${inv.tool} ${inv.command}`;
    let row = stats.get(key);
    if (!row) {
      row = {
        tool: inv.tool,
        command: inv.command,
        calls: 0,
        failures: 0,
        attemptsBeforeSuccess: null,
        done: false,
      };
      stats.set(key, row);
    }
    row.calls += 1;
    if (inv.outcome === "failed") {
      row.failures += 1;
    } else if ((inv.outcome === "ok" || servedUntilStopped(inv)) && !row.done) {
      row.done = true;
      row.attemptsBeforeSuccess = row.failures;
    }
  }
  const commands = [...stats.values()].map(({ done: _done, ...row }) => row);
  // Invented commands are already counted as invented syntax; a command that
  // does not exist can never "recover", so it is not also listed as unrecovered.
  const inventedCommands = new Set(
    invented
      .filter((i) => i.failureClass === "unknown-command")
      .map((i) => `${i.tool} ${i.command}`),
  );
  const unrecovered = commands
    .filter(
      (c) =>
        c.failures > 0 &&
        c.attemptsBeforeSuccess === null &&
        !inventedCommands.has(`${c.tool} ${c.command}`),
    )
    .map((c) => `${c.tool} ${c.command}`);
  const retriesBeforeSuccess = commands.reduce(
    (s, c) => s + (c.attemptsBeforeSuccess ?? 0),
    0,
  );

  const firstOk = (pred: (i: ClassifiedInvocation) => boolean) => {
    const hit = top.find((i) => i.outcome === "ok" && pred(i));
    if (!hit) return null;
    return Math.max(
      0,
      Date.parse(hit.startedAt) + (hit.durationMs ?? 0) - startMs,
    );
  };

  const wranglerCalls = byTool.wrangler ?? 0;
  const helpCalls = top.filter((i) => i.intent === "help").length;
  const capped = (count: number, rule: { each: number; cap: number }) =>
    Math.min(rule.cap, count * rule.each);
  const frictionPenalties: Record<string, number> = {
    inventedSyntax: capped(invented.length, PENALTY.inventedSyntax),
    unrecovered: capped(unrecovered.length, PENALTY.unrecovered),
    wrangler: capped(wranglerCalls, PENALTY.wrangler),
    retries: capped(retriesBeforeSuccess, PENALTY.retries),
    helpChains: capped(
      Math.max(0, helpCalls - PENALTY.helpChains.free),
      PENALTY.helpChains,
    ),
  };
  const frictionScore = Math.max(
    0,
    100 - Object.values(frictionPenalties).reduce((s, v) => s + v, 0),
  );

  return {
    invocations: top.length,
    byTool,
    actions: actions.length,
    actionFailures: actionFailures.length,
    actionSuccessRate:
      settled.length > 0
        ? (settled.length - actionFailures.length) / settled.length
        : null,
    inventedSyntax: invented.length,
    inventedExamples: invented
      .slice(0, 8)
      .map((i) => `${i.tool} ${i.argv.join(" ")}`.trim()),
    helpCalls,
    cliSearchCalls: top.filter((i) => i.command === "cli search").length,
    docsSearchCalls: top.filter((i) => i.command === "docs search").length,
    discoveredBeforeGuessing: firstInvented
      ? lookups.some((l) => l.startedAt < firstInvented.startedAt)
      : null,
    wranglerCalls,
    unrecovered,
    retriesBeforeSuccess,
    buildRuns: actions.filter((i) => i.tool === "cf" && i.command === "build")
      .length,
    firstGreenBuildMs: firstOk((i) => i.tool === "cf" && i.command === "build"),
    firstGreenDryRunMs: firstOk((i) => i.tool === "cf" && isDryRunDeploy(i)),
    totalCliMs: top.reduce((s, i) => s + (i.durationMs ?? 0), 0),
    frictionScore,
    frictionPenalties,
    commands: commands.sort(
      (a, b) => b.failures - a.failures || b.calls - a.calls,
    ),
  };
}

export interface CliCommandFriction {
  tool: CliTool;
  command: string;
  sessions: number;
  /** Share of sessions using the command that failed it at least once. */
  sessionsWithFailure: number;
  failureRate: number;
  /** Share of sessions using the command that never got it to succeed. */
  neverSucceeded: number;
}

/**
 * Cross-session view: which commands cause trouble regardless of who is
 * driving. Sorted by how many sessions hit a failure, so the top of the list is
 * the CLI's own usability backlog.
 */
export function rankCommandFriction(
  reports: CliUsabilityReport[],
): CliCommandFriction[] {
  const rows = new Map<string, CliCommandFriction & { calls: number; failures: number }>();
  for (const report of reports) {
    for (const c of report.commands) {
      const key = `${c.tool} ${c.command}`;
      let row = rows.get(key);
      if (!row) {
        row = {
          tool: c.tool,
          command: c.command,
          sessions: 0,
          sessionsWithFailure: 0,
          failureRate: 0,
          neverSucceeded: 0,
          calls: 0,
          failures: 0,
        };
        rows.set(key, row);
      }
      row.sessions += 1;
      row.calls += c.calls;
      row.failures += c.failures;
      if (c.failures > 0) row.sessionsWithFailure += 1;
      if (c.failures > 0 && c.attemptsBeforeSuccess === null) {
        row.neverSucceeded += 1;
      }
    }
  }
  return [...rows.values()]
    .map(({ calls, failures, ...row }) => ({
      ...row,
      failureRate: calls > 0 ? failures / calls : 0,
    }))
    .sort(
      (a, b) =>
        b.sessionsWithFailure - a.sessionsWithFailure ||
        b.failureRate - a.failureRate ||
        b.sessions - a.sessions,
    );
}
