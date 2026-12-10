/**
 * What a command's help says, held against what the command does.
 *
 * An agent that does not know a CLI reads `--help` and uses what it lists.
 * Help that lists a flag the command then refuses costs every such agent a
 * failed command, and nothing in a session's log says the flag came from the
 * tool: it looks like any other mistake. Pilot 9 found one by reading logs
 * (`cf dev --help` lists `--persist-to`; `cf dev --persist-to` is refused).
 * This finds them without a session.
 *
 * The method is the plainest one there is. For each command: read its help,
 * and for each flag the help lists, run the command with that flag and
 * `--dry-run`. A flag that is accepted parses; a flag that is refused by
 * name is a mismatch. So is the other direction: a flag the command will
 * not run without, which its help does not mark as required.
 *
 * Nothing is executed. A command is tried only if its own help says that
 * its `--dry-run` shows the command without executing it; a command whose
 * dry run does work (`cf deploy --dry-run` builds the project) is left
 * alone and reported as not tried.
 *
 * This file is the pure half: reading help text, choosing what to run, and
 * reading the answers. Running anything is the harness's.
 */

/**
 * Where the check starts by default: the commands a project is built, run
 * and shipped with, and the products the benchmark's tasks are made of.
 */
export const DEFAULT_HELP_CHECK_ROOTS = [
  "init",
  "dev",
  "build",
  "deploy",
  "migrate",
  "workers",
  "previews",
  "durable-objects",
  "d1",
  "kv",
  "r2",
  "queues",
];

export interface HelpFlag {
  /** Without the dashes: "persist-to". */
  name: string;
  short: string | null;
  /** The heading it is listed under: "Global flags", "Options". */
  section: string;
  type: "boolean" | "string" | "number" | "array" | "unknown";
  choices: string[];
  required: boolean;
  description: string;
  /**
   * The help prints the name broken over two lines, because it is longer
   * than the column it is set in. `name` is the whole name; what a reader
   * sees on the flag's own line is only its beginning.
   */
  wrapped: boolean;
}

export interface HelpPositional {
  name: string;
  required: boolean;
}

export interface ParsedHelp {
  /** The usage line: "cf d1 query <database-id>". Null when the text is not a command's help. */
  usage: string | null;
  /** The command's words, without `cf`: ["d1", "query"]. */
  path: string[];
  positionals: HelpPositional[];
  /** Subcommands, each as its words without `cf`. Empty for a command that does something itself. */
  commands: string[][];
  flags: HelpFlag[];
}

const BANNER_END = /^=== END .* ===\s*$/m;

/** Help text without the notice some CLIs print to agents ahead of it. */
function withoutBanner(text: string): string {
  const end = BANNER_END.exec(text);
  return end ? text.slice(end.index + end[0].length) : text;
}

function wordsOf(usage: string): { path: string[]; positionals: HelpPositional[] } {
  const tokens = usage.trim().split(/\s+/).slice(1);
  const path: string[] = [];
  const positionals: HelpPositional[] = [];
  for (const token of tokens) {
    const required = /^<(.+)>$/.exec(token);
    const optional = /^\[(.+)\]$/.exec(token);
    if (required) positionals.push({ name: required[1].replace(/\.\.$/, ""), required: true });
    else if (optional) {
      // "[options]" in a group's usage is not an argument.
      if (optional[1] !== "options") positionals.push({ name: optional[1].replace(/\.\.$/, ""), required: false });
    } else if (positionals.length === 0) path.push(token);
  }
  return { path, positionals };
}

const FLAG_LINE = /^\s{2,}(?:-(\w),\s+)?--([a-z0-9][a-z0-9-]*)(?:\s+(.*))?$/i;
const COMMAND_LINE = /^\s{2}cf\s+(\S.*?)(?:\s{2,}.*)?$/;
const HEADING = /^[A-Z][A-Za-z ]*$/;

function flagFrom(name: string, short: string | null, section: string, text: string, wrapped: boolean): HelpFlag {
  const tags = [...text.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1].trim());
  let type: HelpFlag["type"] = "unknown";
  let choices: string[] = [];
  let required = false;
  for (const tag of tags) {
    if (tag === "boolean" || tag === "string" || tag === "number" || tag === "array") type = tag;
    else if (tag === "count") type = "boolean";
    else if (tag === "required") required = true;
    else if (tag.startsWith("choices:")) choices = [...tag.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  }
  if (type === "unknown" && choices.length) type = "string";
  const description = text.replace(/\s*\[[^\]]*\]/g, "").replace(/\s+/g, " ").trim();
  return { name, short, section, type, choices, required, description, wrapped };
}

/** Reads the help a yargs-style CLI prints for one command. */
export function parseHelp(raw: string): ParsedHelp {
  const lines = withoutBanner(raw).split("\n");
  const usageAt = lines.findIndex((l) => /^cf(\s|$)/.test(l));
  if (usageAt < 0) return { usage: null, path: [], positionals: [], commands: [], flags: [] };
  const usage = lines[usageAt].trim();
  const { path, positionals } = wordsOf(usage);

  const commands: string[][] = [];
  const flags: HelpFlag[] = [];
  let section = "";
  let open: { name: string; short: string | null; section: string; text: string[]; at: number; wrapped: boolean } | null =
    null;
  const close = (): void => {
    if (open) flags.push(flagFrom(open.name, open.short, open.section, open.text.join(" "), open.wrapped));
    open = null;
  };

  for (const line of lines.slice(usageAt + 1)) {
    if (HEADING.test(line)) {
      close();
      section = line.trim();
      continue;
    }
    if (line.trim() === "") {
      close();
      continue;
    }
    // Text at the left margin after the sections is prose about the command.
    if (!/^\s/.test(line)) {
      close();
      section = "";
      continue;
    }
    if (section === "Commands") {
      const command = COMMAND_LINE.exec(line);
      if (command) commands.push(wordsOf(`cf ${command[1]}`).path);
      continue;
    }
    if (section === "" || section === "Positionals") continue;
    const flag = FLAG_LINE.exec(line);
    if (flag) {
      close();
      open = { name: flag[2], short: flag[1] ?? null, section, text: [flag[3] ?? ""], at: line.indexOf("--"), wrapped: false };
    } else if (open) {
      // A name too long for its column carries on under itself, at the
      // margin the names are set at, with the description still to its right.
      const under = /^(\s*)([a-z0-9-]+)(?:\s{2,}(.*))?$/i.exec(line);
      if (under && under[1].length === open.at && !open.wrapped && open.text.length === 1) {
        open.name += under[2];
        open.wrapped = true;
        open.text.push(under[3] ?? "");
      } else {
        open.text.push(line.trim());
      }
    }
  }
  close();
  return { usage, path, positionals, commands, flags };
}

/** A dry run that says of itself that it executes nothing. */
const VALIDATES_ONLY = /without executing/i;

/**
 * Why a command cannot be tried, or null when it can: it has a `--dry-run`,
 * and its help says that the dry run executes nothing.
 */
export function whyNotTried(help: ParsedHelp): string | null {
  if (!help.usage) return "its help could not be read";
  if (help.commands.length) return "it is a group of commands";
  const dryRun = help.flags.find((f) => f.name === "dry-run");
  if (!dryRun) return "it has no --dry-run";
  if (!VALIDATES_ONLY.test(dryRun.description)) {
    return `its --dry-run does work: "${dryRun.description}"`;
  }
  return null;
}

const NEVER_TRIED = new Set(["help", "version", "dry-run"]);
const PLACEHOLDER = "x";

/** The flag with a value of the kind its help asks for. */
export function sampleArgs(flag: HelpFlag, choices: string[] = flag.choices): string[] {
  if (flag.type === "boolean") return [`--${flag.name}`];
  const json = /\bJSON\b/.test(flag.description);
  const value =
    choices[0] ??
    (flag.type === "number" ? "1" : json ? (/JSON array/.test(flag.description) ? "[]" : "{}") : PLACEHOLDER);
  return [`--${flag.name}`, value];
}

/**
 * The command with what it cannot be run without, and `--dry-run`. `also`
 * names flags the command turned out to need that its help does not mark.
 */
export function baseArgv(help: ParsedHelp, also: Array<{ name: string; choices: string[] }> = []): string[] {
  const marked = help.flags.filter((f) => f.required && !NEVER_TRIED.has(f.name));
  const unmarked = also.map((a) => {
    const listed = help.flags.find((f) => f.name === a.name);
    return sampleArgs(
      listed ?? {
        name: a.name,
        short: null,
        section: "",
        type: "string",
        choices: [],
        required: true,
        description: "",
        wrapped: false,
      },
      a.choices.length ? a.choices : listed?.choices,
    );
  });
  return [
    ...help.path,
    ...help.positionals.filter((p) => p.required).map(() => PLACEHOLDER),
    ...marked.flatMap((f) => sampleArgs(f)),
    ...unmarked.flat(),
    "--dry-run",
  ];
}

/**
 * The flag a failed run says it cannot do without, when that is what it
 * says: "--name is required. Pass --name <value> or run interactively."
 */
export function requiredByMessage(message: string): { name: string; choices: string[] } | null {
  const m = /^--([a-z0-9-]+) is required(?! when)(?: \(one of: ([^)]*)\))?/i.exec(message);
  if (!m) return null;
  return { name: m[1], choices: m[2] ? m[2].split(/,\s*/).map((c) => c.trim()) : [] };
}

export interface FlagProbe {
  flag: HelpFlag;
  argv: string[];
}

/** One run for each flag the help lists, beyond the ones `base` already carries. */
export function flagProbes(help: ParsedHelp, base: string[] = baseArgv(help)): FlagProbe[] {
  return help.flags
    .filter((f) => !NEVER_TRIED.has(f.name) && !base.includes(`--${f.name}`))
    .map((flag) => ({ flag, argv: [...base, ...sampleArgs(flag)] }));
}

export interface RunOutput {
  exitCode: number | null;
  output: string;
}

export type ProbeAnswer =
  /** The command parsed with the flag. */
  | { kind: "accepted" }
  /** The command names the flag and refuses it. */
  | { kind: "refused"; message: string }
  /** The command wants another flag beside it. */
  | { kind: "needs"; other: string; message: string }
  /** It failed for a reason that is not the flag's: no project, a value it did not like. */
  | { kind: "other"; message: string };

/** The message of a failed run: the text of the error box, or the first line that says anything. */
export function errorMessage(output: string): string {
  const text = withoutBanner(output);
  const boxed = text
    .split("\n")
    .filter((l) => l.startsWith("│"))
    .map((l) => l.replace(/^│\s?/, "").trim())
    .filter(Boolean);
  if (boxed.length) return boxed.join(" ");
  return text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
}

/** What a run with one flag says about that flag. */
export function classifyProbe(flag: HelpFlag, run: RunOutput): ProbeAnswer {
  if (run.exitCode === 0) return { kind: "accepted" };
  const message = errorMessage(run.output);
  const named = (text: string): boolean => text === flag.name || text === camel(flag.name);
  const needs = /--([a-z0-9-]+) can only be used with --([a-z0-9-]+)/i.exec(message);
  if (needs && named(needs[1])) return { kind: "needs", other: needs[2], message };
  const unsupported = /--([a-z0-9-]+) is not supported by /i.exec(message);
  if (unsupported && named(unsupported[1])) return { kind: "refused", message };
  // "This command has no local equivalent. Re-run without --local to use the Cloudflare API."
  const without = /Re-run without --([a-z0-9-]+)/i.exec(message);
  if (without && named(without[1])) return { kind: "refused", message };
  const unknown = /Unknown arguments?: (.+)$/i.exec(message);
  if (unknown && unknown[1].split(/,\s*/).some((a) => named(a.trim()))) return { kind: "refused", message };
  return { kind: "other", message };
}

function camel(name: string): string {
  return name.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

export type FlagVerdict =
  | "accepted"
  /** Listed in help and refused by name. */
  | "refused"
  /** Accepted beside another flag the command also accepts. */
  | "conditional"
  /** Wants another flag beside it, and the command refuses that one. */
  | "unusable"
  /** Could not be told: the run failed for another reason. */
  | "untold";

export interface FlagResult {
  command: string;
  flag: string;
  section: string;
  verdict: FlagVerdict;
  /** What the command said, for anything but "accepted". */
  message: string | null;
  /** The flag it wanted beside it, for "conditional" and "unusable". */
  needs: string | null;
  argv: string[];
}

/** A flag the command would not run without, which its help does not mark as required. */
export interface UnmarkedRequired {
  command: string;
  flag: string;
  /** Whether the help lists the flag at all. */
  listed: boolean;
  message: string;
}

export interface CommandResult {
  command: string;
  /** Null when its flags were tried. */
  notTried: string | null;
  flags: FlagResult[];
  unmarkedRequired: UnmarkedRequired[];
  /** Flags whose names the help prints broken over two lines. */
  wrappedNames: string[];
}

export interface HelpCheckReport {
  cli: string;
  version: string | null;
  roots: string[];
  commands: CommandResult[];
}

export interface HelpCheckSummary {
  /** Commands that do something themselves, groups left out. */
  commands: number;
  tried: number;
  notTried: Array<{ reason: string; commands: string[] }>;
  flags: number;
  accepted: number;
  conditional: number;
  untold: number;
  /** Listed and not usable: refused outright, or wanting a flag that is refused. */
  refused: FlagResult[];
  /** For each refused flag: how many commands list it, how many refuse it, and in what words. */
  byFlag: Array<{
    flag: string;
    section: string;
    listedOn: number;
    refusedOn: number;
    said: Array<{ message: string; commands: string[] }>;
  }>;
  unmarkedRequired: UnmarkedRequired[];
  wrappedNames: Array<{ command: string; flag: string }>;
}

const GROUP = "it is a group of commands";

/** A command's answer with its own name taken out, so that the same answer from two commands reads the same. */
function wording(cli: string, result: FlagResult): string {
  const said = result.message ?? "";
  const general = said.split(`${cli} ${result.command}`).join(`${cli} <command>`);
  // "The local explorer API does not implement DELETE /d1/database/x." differs for every command.
  const first = general.split(/(?<=\.)\s/).slice(0, 2).join(" ");
  return result.verdict === "unusable" ? `${first} (and --${result.needs} is refused)` : first;
}

export function summarizeHelpCheck(report: HelpCheckReport): HelpCheckSummary {
  const leaves = report.commands.filter((c) => c.notTried !== GROUP);
  const tried = leaves.filter((c) => c.notTried === null);
  const reasons = new Map<string, string[]>();
  for (const c of leaves) {
    if (c.notTried === null) continue;
    reasons.set(c.notTried, [...(reasons.get(c.notTried) ?? []), c.command]);
  }
  const flags = tried.flatMap((c) => c.flags);
  const refused = flags.filter((f) => f.verdict === "refused" || f.verdict === "unusable");
  const names = [...new Set(refused.map((f) => f.flag))].sort();
  return {
    commands: leaves.length,
    tried: tried.length,
    notTried: [...reasons].map(([reason, commands]) => ({ reason, commands: commands.sort() })),
    flags: flags.length,
    accepted: flags.filter((f) => f.verdict === "accepted").length,
    conditional: flags.filter((f) => f.verdict === "conditional").length,
    untold: flags.filter((f) => f.verdict === "untold").length,
    refused,
    byFlag: names.map((flag) => {
      const mine = refused.filter((f) => f.flag === flag);
      const said = new Map<string, string[]>();
      for (const f of mine) said.set(wording(report.cli, f), [...(said.get(wording(report.cli, f)) ?? []), f.command]);
      return {
        flag,
        section: mine[0].section,
        listedOn: flags.filter((f) => f.flag === flag).length,
        refusedOn: mine.length,
        said: [...said]
          .map(([message, commands]) => ({ message, commands: commands.sort() }))
          .sort((a, b) => b.commands.length - a.commands.length),
      };
    }),
    unmarkedRequired: leaves.flatMap((c) => c.unmarkedRequired),
    wrappedNames: leaves.flatMap((c) => c.wrappedNames.map((flag) => ({ command: c.command, flag }))),
  };
}

function listed(cli: string, commands: string[], most = 6): string {
  const shown = commands.slice(0, most).map((c) => `\`${cli} ${c}\``);
  return commands.length > most ? `${shown.join(", ")} and ${commands.length - most} more` : shown.join(", ");
}

/** The report as Markdown: what was tried, and where help and behaviour part. */
export function renderHelpCheck(report: HelpCheckReport): string {
  const s = summarizeHelpCheck(report);
  const cli = report.cli;
  const lines: string[] = [
    `# Help against behaviour: ${cli}${report.version ? ` ${report.version}` : ""}`,
    "",
    `Under ${report.roots.map((r) => `\`${cli} ${r}\``).join(", ")}: ${s.commands} commands, ${s.tried} of them tried with \`--dry-run\` and each flag their help lists.`,
    "",
    `${s.flags} flags tried: ${s.accepted} accepted, ${s.conditional} accepted beside another flag, ${s.refused.length} listed and refused, ${s.untold} not told (the run failed for a reason that was not the flag's).`,
  ];
  if (s.byFlag.length) {
    lines.push(
      "",
      "## Flags that help lists and commands refuse",
      "",
      "| Flag | Listed under | Commands listing it | Commands refusing it |",
      "| --- | --- | ---: | ---: |",
    );
    for (const f of s.byFlag) lines.push(`| \`--${f.flag}\` | ${f.section} | ${f.listedOn} | ${f.refusedOn} |`);
    lines.push("", "| Flag | What the command says | Commands |", "| --- | --- | --- |");
    for (const f of s.byFlag) {
      for (const said of f.said) {
        lines.push(`| \`--${f.flag}\` | ${said.message} | ${said.commands.length}: ${listed(cli, said.commands)} |`);
      }
    }
  }
  if (s.unmarkedRequired.length) {
    lines.push(
      "",
      "## Flags a command will not run without, not marked as required",
      "",
      "| Command | Flag | What the command says |",
      "| --- | --- | --- |",
    );
    for (const u of s.unmarkedRequired) {
      lines.push(`| \`${cli} ${u.command}\` | \`--${u.flag}\`${u.listed ? "" : " (not listed)"} | ${u.message} |`);
    }
  }
  if (s.wrappedNames.length) {
    lines.push("", "## Flag names that help prints broken over two lines", "");
    for (const w of s.wrappedNames) lines.push(`- \`${cli} ${w.command}\`: \`--${w.flag}\``);
  }
  if (s.notTried.length) {
    lines.push("", "## Not tried", "");
    for (const n of s.notTried) lines.push(`- Because ${n.reason}: ${listed(cli, n.commands, 12)}.`);
  }
  return `${lines.join("\n")}\n`;
}
