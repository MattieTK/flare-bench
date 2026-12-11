import { describe, expect, it } from "vitest";
import {
  baseArgv,
  classifyProbe,
  errorMessage,
  flagProbes,
  parseHelp,
  renderHelpCheck,
  requiredByMessage,
  sampleArgs,
  summarizeHelpCheck,
  whyNotTried,
  type RunOutput,
} from "@flare-bench/core";
import { checkHelp, hostCliRun } from "../packages/eval-harness/src/cli-help-check.ts";

// Help text as cf 1.0.0-rc.9 prints it, with the notice it shows to agents first.
const BANNER = `=== STOP: AGENT COMMAND DISCOVERY ===
AGENTS: Do not explore commands by chaining nested --help calls.
  cf cli search "<describe the task you want to accomplish>"
=== END AGENT COMMAND DISCOVERY ===
`;

const GLOBAL = `Global flags
  -q, --quiet       Suppress non-essential output     [boolean] [default: false]
  -z, --zone        Zone ID or domain name (overrides CLOUDFLARE_ZONE_ID)
                                                                        [string]
      --profile     Use a specific auth profile                         [string]
  -m, --mode        Mode used to evaluate project configuration         [string]
      --local       Use local resource simulations    [boolean] [default: false]
      --persist-to  Directory holding local persisted state (default:
                    .cloudflare/state next to cloudflare.config.ts)     [string]
  -h, --help        Show help                                          [boolean]
  -v, --version     Show version number                                [boolean]
`;

const ARGS_ONLY = `      --dry-run  Parse arguments and show the command without executing it
                                                      [boolean] [default: false]`;

const DEV = `${BANNER}cf dev [implArgs..]

Run the project's Cloudflare dev server

Positionals
  implArgs  Arguments forwarded to the selected development server
                                                           [array] [default: []]

${GLOBAL}
Options
${ARGS_ONLY}

cf dev starts the appropriate development server for your project. It runs your
framework's dev command when available.
`;

const BUILD = `${BANNER}cf build

Build a project for Cloudflare

${GLOBAL}
Options
${ARGS_ONLY}
`;

const DEPLOY = `${BANNER}cf deploy [directory]

Deploy a Worker, static site, or full-stack application to Cloudflare

Positionals
  directory  Directory containing prebuilt static assets.               [string]

${GLOBAL}
Options
      --dry-run             Build a project and run checks without actually
                            uploading the Worker      [boolean] [default: false]
      --prebuilt            Deploy existing Build Output Specification files
                            without building          [boolean] [default: false]
      --message             A message to associate with this Worker Version
  -f, --force               Replace an active Worker traffic split without
                            prompting                 [boolean] [default: false]
      --containers-rollout  Rollout strategy for Container changes.
                                       [choices: "immediate", "gradual", "none"]
`;

const D1 = `${BANNER}cf d1

D1 is Cloudflare's managed, serverless database.

Commands
  cf d1 create                  Create D1 Database
  cf d1 delete <database-id>    Delete D1 Database
  cf d1 list                    List D1 Databases
  cf d1 query <database-id>     Query D1 Database

${GLOBAL}`;

const D1_CREATE = `${BANNER}cf d1 create

Create a new D1 database in your account.

${GLOBAL}
Options
      --jurisdiction  Specify the location to restrict the D1 database to.
                                       [string] [choices: "eu", "fedramp", "us"]
      --name          D1 database name.                                 [string]
      --dry-run       Validate and show what would happen without executing
                                                      [boolean] [default: false]
      --body          Raw JSON request body (bypasses individual flags) [string]

To inspect the exact API request, run cf schema d1 create
`;

const D1_LIST = `${BANNER}cf d1 list

List D1 Databases

${GLOBAL}
Options
      --name      a database name to search for.                        [string]
      --page      Page number of paginated results.                     [number]
      --dry-run   Validate and show what would happen without executing
                                                      [boolean] [default: false]
`;

const D1_DELETE = `${BANNER}cf d1 delete <database-id>

Delete D1 Database

Positionals
  database-id  D1 database identifier (UUID).                [string] [required]

${GLOBAL}
Options
      --dry-run   Validate and show what would happen without executing
                                                      [boolean] [default: false]
`;

const D1_QUERY = `${BANNER}cf d1 query <database-id>

Execute a SQL query against a D1 database and return results as objects.

Positionals
  database-id  D1 database identifier (UUID).                [string] [required]

${GLOBAL}
Options
      --params   The params field                                        [array]
      --sql      Your SQL query. Supports multiple statements, joined by
                 semicolons, which will be executed as a batch.         [string]
      --batch    The batch field. Provide as a JSON array of objects or
                 @path/to/file.json.                                    [string]
      --dry-run  Validate and show what would happen without executing
                                                      [boolean] [default: false]
`;

const WRAPPED = `${BANNER}cf workers deployments create

Create Deployment

${GLOBAL}
Options
      --durable-objects-code-update-mode    How to apply Durable Object code
                                            updates.
                                     [string] [choices: "immediate", "deferred"]
      --durable-objects-code-update-max-de  Maximum number of seconds, up to
      lay                                   86400, that an active Durable Object
                                            can keep running its current code.
                                                                        [number]
      --dry-run                             Validate and show what would happen
                                            without executing
                                                      [boolean] [default: false]
`;

const box = (message: string): RunOutput => ({ exitCode: 1, output: `\n┌ Error\n│ ${message}\n└\n` });
const ok: RunOutput = { exitCode: 0, output: '{ "dryRun": true, "executed": false }' };

/** A CLI that answers the way rc.9 answers, for the commands above. */
function fakeCli(): { run: (argv: string[]) => Promise<RunOutput>; ran: string[][] } {
  const helps: Record<string, string> = {
    dev: DEV,
    build: BUILD,
    deploy: DEPLOY,
    d1: D1,
    "d1 create": D1_CREATE,
    "d1 list": D1_LIST,
    "d1 delete": D1_DELETE,
    "d1 query": D1_QUERY,
    "workers deployments create": WRAPPED,
  };
  const ran: string[][] = [];
  const run = async (argv: string[]): Promise<RunOutput> => {
    ran.push(argv);
    const has = (flag: string): boolean => argv.includes(flag);
    const words = argv.filter((a) => !a.startsWith("-"));
    const name = Object.keys(helps)
      .sort((a, b) => b.length - a.length)
      .find((k) => words.slice(0, k.split(" ").length).join(" ") === k);
    if (!name) return box(`Unknown command: ${words[0]}`);
    if (has("--help")) return { exitCode: 0, output: helps[name] };
    if (!has("--dry-run")) throw new Error(`the check ran something for real: ${argv.join(" ")}`);
    if (name === "dev") {
      if (has("--persist-to")) return box("--persist-to is not supported by cf dev.");
      if (has("--local")) return box("--local is not supported by cf dev.");
      return ok;
    }
    if (name === "build") {
      if (has("--local")) return box("--local is not supported by cf build.");
      if (has("--persist-to")) return box("--persist-to can only be used with --local.");
      return ok;
    }
    if (has("--persist-to") && !has("--local")) return box("--persist-to can only be used with --local.");
    if (name === "d1 create") {
      if (!has("--name") && !has("--body")) return box("--name is required. Pass --name <value> or run interactively.");
      if (has("--local")) {
        return box(
          "This command has no local equivalent. Re-run without --local to use the Cloudflare API. The local explorer API does not implement POST /d1/database.",
        );
      }
      return ok;
    }
    if (name === "d1 delete") {
      if (words.length < 3) return box("Not enough non-option arguments: got 0, need at least 1");
      if (has("--local")) {
        return box(
          "This command has no local equivalent. Re-run without --local to use the Cloudflare API. The local explorer API does not implement DELETE /d1/database/x.",
        );
      }
      return ok;
    }
    if (name === "d1 query") {
      if (words.length < 3) return box("Not enough non-option arguments: got 0, need at least 1");
      if (has("--params") && !has("--sql")) return box("Implications failed: params -> sql");
      return ok;
    }
    if (name === "workers deployments create") {
      if (has("--durable-objects-code-update-max-de")) {
        return box("Unknown arguments: durable-objects-code-update-max-de, durableObjectsCodeUpdateMaxDe");
      }
      return ok;
    }
    return ok;
  };
  return { run, ran };
}

describe("reading a command's help", () => {
  it("reads the command, its arguments and its flags, past the notice printed to agents", () => {
    const help = parseHelp(DEV);
    expect(help.usage).toBe("cf dev [implArgs..]");
    expect(help.path).toEqual(["dev"]);
    expect(help.positionals).toEqual([{ name: "implArgs", required: false }]);
    expect(help.commands).toEqual([]);
    expect(help.flags.map((f) => f.name)).toEqual([
      "quiet",
      "zone",
      "profile",
      "mode",
      "local",
      "persist-to",
      "help",
      "version",
      "dry-run",
    ]);
    const persist = help.flags.find((f) => f.name === "persist-to")!;
    expect(persist).toMatchObject({ section: "Global flags", type: "string", short: null, required: false, wrapped: false });
    expect(persist.description).toBe(
      "Directory holding local persisted state (default: .cloudflare/state next to cloudflare.config.ts)",
    );
    expect(help.flags.find((f) => f.name === "zone")).toMatchObject({ short: "z", type: "string" });
    expect(help.flags.find((f) => f.name === "local")).toMatchObject({ type: "boolean" });
    expect(help.flags.find((f) => f.name === "dry-run")).toMatchObject({ section: "Options", type: "boolean" });
  });

  it("reads choices, flags with no type given, and required arguments", () => {
    const deploy = parseHelp(DEPLOY);
    expect(deploy.flags.find((f) => f.name === "containers-rollout")).toMatchObject({
      type: "string",
      choices: ["immediate", "gradual", "none"],
    });
    expect(deploy.flags.find((f) => f.name === "message")).toMatchObject({ type: "unknown" });
    expect(deploy.flags.find((f) => f.name === "force")).toMatchObject({ short: "f", type: "boolean" });
    expect(parseHelp(D1_QUERY).positionals).toEqual([{ name: "database-id", required: true }]);
    expect(parseHelp(D1_QUERY).path).toEqual(["d1", "query"]);
  });

  it("reads a group's commands without their arguments", () => {
    const d1 = parseHelp(D1);
    expect(d1.commands).toEqual([
      ["d1", "create"],
      ["d1", "delete"],
      ["d1", "list"],
      ["d1", "query"],
    ]);
    // The line in the notice that begins "cf cli search" is not a command of this group.
    expect(d1.commands.flat()).not.toContain("cli");
  });

  it("puts back together a name the help breaks over two lines", () => {
    const flags = parseHelp(WRAPPED).flags;
    const delay = flags.find((f) => f.name.startsWith("durable-objects-code-update-max"))!;
    expect(delay.name).toBe("durable-objects-code-update-max-delay");
    expect(delay.wrapped).toBe(true);
    expect(delay.type).toBe("number");
    expect(delay.description).toBe(
      "Maximum number of seconds, up to 86400, that an active Durable Object can keep running its current code.",
    );
    // A description that carries on is not a name carrying on.
    expect(flags.find((f) => f.name === "durable-objects-code-update-mode")).toMatchObject({
      wrapped: false,
      choices: ["immediate", "deferred"],
    });
    expect(flags.map((f) => f.name)).not.toContain("lay");
  });

  it("says so when the text is not a command's help", () => {
    expect(parseHelp("┌ Error\n│ Unknown command: execute\n└\n").usage).toBeNull();
    expect(parseHelp("").flags).toEqual([]);
  });
});

describe("choosing what to run", () => {
  it("tries a command only when its help says its dry run executes nothing", () => {
    expect(whyNotTried(parseHelp(DEV))).toBeNull();
    expect(whyNotTried(parseHelp(D1_CREATE))).toBeNull();
    expect(whyNotTried(parseHelp(DEPLOY))).toBe(
      'its --dry-run does work: "Build a project and run checks without actually uploading the Worker"',
    );
    expect(whyNotTried(parseHelp(D1))).toBe("it is a group of commands");
    expect(whyNotTried(parseHelp(DEV.replace(ARGS_ONLY, "")))).toBe("it has no --dry-run");
    expect(whyNotTried(parseHelp("nothing"))).toBe("its help could not be read");
  });

  it("gives each flag a value of the kind its help asks for", () => {
    const query = parseHelp(D1_QUERY);
    const flag = (name: string) => query.flags.find((f) => f.name === name)!;
    expect(sampleArgs(flag("local"))).toEqual(["--local"]);
    expect(sampleArgs(flag("sql"))).toEqual(["--sql", "x"]);
    expect(sampleArgs(flag("batch"))).toEqual(["--batch", "[]"]);
    expect(sampleArgs(parseHelp(D1_CREATE).flags.find((f) => f.name === "body")!)).toEqual(["--body", "{}"]);
    expect(sampleArgs(parseHelp(D1_LIST).flags.find((f) => f.name === "page")!)).toEqual(["--page", "1"]);
    expect(sampleArgs(parseHelp(D1_CREATE).flags.find((f) => f.name === "jurisdiction")!)).toEqual([
      "--jurisdiction",
      "eu",
    ]);
  });

  it("runs every flag beside what the command cannot do without, always as a dry run", () => {
    const query = parseHelp(D1_QUERY);
    expect(baseArgv(query)).toEqual(["d1", "query", "x", "--dry-run"]);
    const probes = flagProbes(query);
    expect(probes.map((p) => p.flag.name)).toEqual([
      "quiet",
      "zone",
      "profile",
      "mode",
      "local",
      "persist-to",
      "params",
      "sql",
      "batch",
    ]);
    for (const probe of probes) expect(probe.argv).toContain("--dry-run");
    expect(probes.find((p) => p.flag.name === "sql")!.argv).toEqual(["d1", "query", "x", "--dry-run", "--sql", "x"]);
    // A flag the command turned out to need joins every run, and is not tried again.
    const create = parseHelp(D1_CREATE);
    const base = baseArgv(create, [{ name: "name", choices: [] }]);
    expect(base).toEqual(["d1", "create", "--name", "x", "--dry-run"]);
    expect(flagProbes(create, base).map((p) => p.flag.name)).not.toContain("name");
  });

  it("reads which flag a refusal to run asks for", () => {
    expect(requiredByMessage("--name is required. Pass --name <value> or run interactively.")).toEqual({
      name: "name",
      choices: [],
    });
    expect(requiredByMessage("--type is required (one of: worker, http_pull). Pass --type <value>.")).toEqual({
      name: "type",
      choices: ["worker", "http_pull"],
    });
    expect(requiredByMessage("--keys is required (or pass --body with this field set).")).toEqual({
      name: "keys",
      choices: [],
    });
    // A condition on another flag is not a flag the command cannot run without.
    expect(requiredByMessage("--destination-type is required when any --destination-* flag is set")).toBeNull();
    expect(requiredByMessage("Not enough non-option arguments: got 0, need at least 1")).toBeNull();
  });
});

describe("reading the answer", () => {
  const dev = parseHelp(DEV);
  const flag = (name: string) => dev.flags.find((f) => f.name === name)!;

  it("takes the message out of the error box", () => {
    expect(errorMessage(box("--local is not supported by cf dev.").output)).toBe("--local is not supported by cf dev.");
    expect(errorMessage("\n┌ Error\n│ No cloudflare.config.ts found in this directory or any parent. Run the command\n│ inside a project.\n└\n")).toBe(
      "No cloudflare.config.ts found in this directory or any parent. Run the command inside a project.",
    );
    expect(errorMessage("plain failure\nmore")).toBe("plain failure");
  });

  it("tells a flag refused by name from a run that failed for another reason", () => {
    expect(classifyProbe(flag("mode"), ok)).toEqual({ kind: "accepted" });
    expect(classifyProbe(flag("persist-to"), box("--persist-to is not supported by cf dev."))).toMatchObject({
      kind: "refused",
    });
    expect(
      classifyProbe(flag("local"), box("This command has no local equivalent. Re-run without --local to use the Cloudflare API.")),
    ).toMatchObject({ kind: "refused" });
    expect(classifyProbe(flag("persist-to"), box("Unknown arguments: persist-to, persistTo"))).toMatchObject({
      kind: "refused",
    });
    expect(classifyProbe(flag("persist-to"), box("--persist-to can only be used with --local."))).toEqual({
      kind: "needs",
      other: "local",
      message: "--persist-to can only be used with --local.",
    });
    // A refusal that names some other flag says nothing about this one.
    expect(classifyProbe(flag("mode"), box("--local is not supported by cf dev."))).toMatchObject({ kind: "other" });
    expect(classifyProbe(flag("mode"), box("No cloudflare.config.ts found in this directory."))).toMatchObject({
      kind: "other",
    });
    expect(classifyProbe(flag("mode"), { exitCode: null, output: "" })).toMatchObject({ kind: "other" });
  });
});

describe("the check, against a CLI that answers as cf 1.0.0-rc.9 does", () => {
  it("finds the flags that help lists and commands refuse", async () => {
    const cli = fakeCli();
    const report = await checkHelp(cli.run, { roots: ["dev", "build", "deploy", "d1"], version: "1.0.0-rc.9" });
    const of = (command: string) => report.commands.find((c) => c.command === command)!;
    const verdict = (command: string, name: string) => of(command).flags.find((f) => f.flag === name)!;

    expect(report.commands.map((c) => c.command)).toEqual([
      "build",
      "d1",
      "d1 create",
      "d1 delete",
      "d1 list",
      "d1 query",
      "deploy",
      "dev",
    ]);
    // What pilot 9's sessions ran into.
    expect(verdict("dev", "persist-to")).toMatchObject({ verdict: "refused", message: "--persist-to is not supported by cf dev." });
    expect(verdict("dev", "local").verdict).toBe("refused");
    expect(verdict("dev", "mode").verdict).toBe("accepted");
    // A flag that wants another beside it is usable only where the command takes that one.
    expect(verdict("build", "persist-to")).toMatchObject({ verdict: "unusable", needs: "local" });
    expect(verdict("d1 list", "persist-to")).toMatchObject({ verdict: "conditional", needs: "local" });
    expect(verdict("d1 list", "local").verdict).toBe("accepted");
    expect(verdict("d1 delete", "local").verdict).toBe("refused");
    expect(verdict("d1 delete", "persist-to").verdict).toBe("unusable");
    // A failure that is not the flag's is not held against the flag.
    expect(verdict("d1 query", "params")).toMatchObject({ verdict: "untold", message: "Implications failed: params -> sql" });

    expect(of("d1").notTried).toBe("it is a group of commands");
    expect(of("deploy").notTried).toMatch(/^its --dry-run does work/);
    expect(of("deploy").flags).toEqual([]);

    // Nothing was run that was not a request for help or a dry run. (The fake throws otherwise.)
    for (const argv of cli.ran) expect(argv.includes("--help") || argv.includes("--dry-run")).toBe(true);
    expect(cli.ran.some((argv) => argv[0] === "deploy" && !argv.includes("--help"))).toBe(false);
  });

  it("finds a flag the command will not run without, and then tries the rest beside it", async () => {
    const cli = fakeCli();
    const report = await checkHelp(cli.run, { roots: ["d1 create"] });
    const [create] = report.commands;
    expect(create.notTried).toBeNull();
    expect(create.unmarkedRequired).toEqual([
      {
        command: "d1 create",
        flag: "name",
        listed: true,
        message: "--name is required. Pass --name <value> or run interactively.",
      },
    ]);
    expect(create.flags.map((f) => f.flag)).not.toContain("name");
    for (const f of create.flags) expect(f.argv).toContain("--name");
    expect(create.flags.find((f) => f.flag === "jurisdiction")!.verdict).toBe("accepted");
    expect(create.flags.find((f) => f.flag === "local")!.verdict).toBe("refused");
  });

  it("uses the whole of a name the help breaks in two, and reports the break", async () => {
    const cli = fakeCli();
    const report = await checkHelp(cli.run, { roots: ["workers deployments create"] });
    const [create] = report.commands;
    expect(create.wrappedNames).toEqual(["durable-objects-code-update-max-delay"]);
    expect(create.flags.find((f) => f.flag === "durable-objects-code-update-max-delay")!.verdict).toBe("accepted");
    expect(cli.ran.some((argv) => argv.includes("--durable-objects-code-update-max-de"))).toBe(false);
  });

  it("says when a command it was pointed at is not there", async () => {
    const report = await checkHelp(fakeCli().run, { roots: ["nothing"] });
    expect(report.commands).toEqual([
      { command: "nothing", notTried: "its help could not be read", flags: [], unmarkedRequired: [], wrappedNames: [] },
    ]);
  });

  it("stops at the depth it is given", async () => {
    const report = await checkHelp(fakeCli().run, { roots: ["d1"], maxDepth: 0 });
    expect(report.commands.map((c) => c.command)).toEqual(["d1"]);
  });

  it("summarises by flag, in the commands' own words", async () => {
    const report = await checkHelp(fakeCli().run, {
      roots: ["dev", "build", "deploy", "d1", "workers deployments create"],
      version: "1.0.0-rc.9",
    });
    const summary = summarizeHelpCheck(report);
    expect(summary.commands).toBe(8);
    expect(summary.tried).toBe(7);
    expect(summary.notTried).toEqual([
      {
        reason: 'its --dry-run does work: "Build a project and run checks without actually uploading the Worker"',
        commands: ["deploy"],
      },
    ]);
    const local = summary.byFlag.find((f) => f.flag === "local")!;
    expect(local).toMatchObject({ section: "Global flags", listedOn: 7, refusedOn: 4 });
    expect(local.said).toEqual([
      { message: "--local is not supported by cf <command>.", commands: ["build", "dev"] },
      {
        message: "This command has no local equivalent. Re-run without --local to use the Cloudflare API.",
        commands: ["d1 create", "d1 delete"],
      },
    ]);
    const persist = summary.byFlag.find((f) => f.flag === "persist-to")!;
    expect(persist).toMatchObject({ listedOn: 7, refusedOn: 4 });
    expect(summary.conditional).toBe(3);
    expect(summary.unmarkedRequired.map((u) => `${u.command} --${u.flag}`)).toEqual(["d1 create --name"]);
    expect(summary.wrappedNames).toEqual([
      { command: "workers deployments create", flag: "durable-objects-code-update-max-delay" },
    ]);
    expect(summary.flags).toBe(summary.accepted + summary.conditional + summary.refused.length + summary.untold);

    const text = renderHelpCheck(report);
    expect(text).toContain("# Help against behaviour: cf 1.0.0-rc.9");
    expect(text).toContain("| `--local` | Global flags | 7 | 4 |");
    expect(text).toContain("| `--persist-to` | --persist-to is not supported by cf <command>. | 1: `cf dev` |");
    expect(text).toContain("| `cf d1 create` | `--name` | --name is required. Pass --name <value> or run interactively. |");
    expect(text).toContain("- `cf workers deployments create`: `--durable-objects-code-update-max-delay`");
    expect(text).toContain("## Not tried");
  });
});

describe("running the real CLI", () => {
  it("refuses anything that is not a request for help or a dry run", async () => {
    const run = hostCliRun({ bin: "/nonexistent/cf", cwd: process.cwd() });
    await expect(run(["deploy"])).rejects.toThrow(/refusing to run without --dry-run/);
    await expect(run(["d1", "delete", "x"])).rejects.toThrow(/refusing to run/);
    // Allowed to try, and the missing executable is reported and not thrown.
    await expect(run(["dev", "--dry-run"])).resolves.toMatchObject({ exitCode: null });
  });
});
