import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  analyzeCliUsage,
  classifyInvocation,
  normalizeCommand,
  rankCommandFriction,
  type CliInvocation,
} from "@flare-bench/core";
import {
  DEV_REGISTRY_CHOSEN,
  installDevRegistryWrapper,
  installRecorderWrapper,
  isPrivateNodeModules,
  parseCliLog,
  readCliLog,
  recorderEnv,
} from "@flare-bench/eval-harness";

let clock = Date.parse("2026-12-09T10:00:00.000Z");
function inv(
  argv: string,
  exitCode: number | null,
  extra: Partial<CliInvocation> = {},
): CliInvocation {
  clock += 10_000;
  return {
    id: `p${clock}`,
    tool: "cf",
    argv: argv.split(" ").filter(Boolean),
    cwd: "/w",
    startedAt: new Date(clock).toISOString(),
    durationMs: exitCode === null ? null : 2000,
    exitCode,
    stdoutTail: "",
    stderrTail: "",
    nested: false,
    script: null,
    ...extra,
  };
}

const UNKNOWN_CMD = { stderrTail: "┌ Error\n│ Unknown command: publish\n└" };
const UNKNOWN_ARG = { stderrTail: "│ Unknown arguments: remote, r\n└" };

describe("command normalization and classification", () => {
  it("reduces argv to the command path, dropping resource names and flags", () => {
    expect(normalizeCommand(["build"])).toBe("build");
    expect(normalizeCommand(["deploy", "--prebuilt", "--dry-run"])).toBe("deploy");
    expect(normalizeCommand(["deploy", "dist"])).toBe("deploy");
    expect(normalizeCommand(["d1", "create", "ledger-db"])).toBe("d1 create");
    expect(normalizeCommand(["d1", "migrations", "apply", "abc123", "--local"])).toBe(
      "d1 migrations apply",
    );
    expect(normalizeCommand(["kv", "namespace", "create", "CACHE"])).toBe(
      "kv namespace create",
    );
    expect(normalizeCommand(["cli", "search", "create a d1 database"])).toBe(
      "cli search",
    );
    expect(normalizeCommand(["workers", "check", "--prebuilt"])).toBe("workers check");
    expect(normalizeCommand(["--help"])).toBe("--help");
    expect(normalizeCommand([])).toBe("(none)");
  });

  it("classifies intent and failure class from argv and output", () => {
    expect(classifyInvocation(inv("d1 --help", 0)).intent).toBe("help");
    expect(classifyInvocation(inv("cli search deploy-a-worker", 0)).intent).toBe(
      "discovery",
    );
    expect(classifyInvocation(inv("docs search queues", 0)).intent).toBe("discovery");
    expect(classifyInvocation(inv("schema d1 create", 0)).intent).toBe("discovery");
    expect(classifyInvocation(inv("publish", 1, UNKNOWN_CMD))).toMatchObject({
      intent: "action",
      outcome: "failed",
      failureClass: "unknown-command",
    });
    expect(classifyInvocation(inv("dev --remote", 1, UNKNOWN_ARG)).failureClass).toBe(
      "unknown-argument",
    );
    expect(
      classifyInvocation(
        inv("d1 list", 1, {
          stderrTail: "Invalid format for Authorization header [code: 6111]",
        }),
      ).failureClass,
    ).toBe("auth");
    expect(
      classifyInvocation(inv("build", 1, { stderrTail: "error TS2304" })).failureClass,
    ).toBe("build");
    expect(classifyInvocation(inv("dev", null)).outcome).toBe("terminated");
  });
});

describe("CLI usability report", () => {
  it("is frictionless for a clean session", () => {
    const start = new Date(clock + 5_000).toISOString();
    const report = analyzeCliUsage(
      [
        inv("workers types", 0),
        inv("build", 0),
        inv("deploy --prebuilt --dry-run", 0),
        inv("dev --port 8787", null),
      ],
      start,
    );
    expect(report).toMatchObject({
      invocations: 4,
      actions: 4,
      actionFailures: 0,
      actionSuccessRate: 1,
      inventedSyntax: 0,
      discoveredBeforeGuessing: null,
      unrecovered: [],
      retriesBeforeSuccess: 0,
      buildRuns: 1,
      frictionScore: 100,
    });
    // build started 15s after session start and ran 2s
    expect(report.firstGreenBuildMs).toBe(17_000);
    expect(report.firstGreenDryRunMs).toBe(27_000);
  });

  it("counts invented syntax, retries, unrecovered commands and wrangler use", () => {
    const report = analyzeCliUsage([
      inv("publish", 1, UNKNOWN_CMD),
      inv("dev --remote", 1, UNKNOWN_ARG),
      inv("--help", 0),
      inv("cli search run-dev-server", 0),
      inv("build", 1, { stderrTail: "error TS2304: Cannot find name" }),
      inv("build", 1, { stderrTail: "error TS2551" }),
      inv("build", 0),
      inv("d1 migrations apply db --local", 1, { stderrTail: "no such database" }),
      inv("d1 execute db --command select", 0, { tool: "wrangler" }),
      // nested process of the wrangler call above: must not be counted
      inv("d1 execute db --command select", 0, { tool: "wrangler", nested: true }),
    ]);
    expect(report.invocations).toBe(9);
    expect(report.byTool).toEqual({ cf: 8, wrangler: 1 });
    expect(report.inventedSyntax).toBe(2);
    expect(report.inventedExamples).toEqual(["cf publish", "cf dev --remote"]);
    expect(report.discoveredBeforeGuessing).toBe(false);
    expect(report.helpCalls).toBe(1);
    expect(report.cliSearchCalls).toBe(1);
    expect(report.retriesBeforeSuccess).toBe(2);
    // `cf publish` does not exist, so it is invented syntax, not an unrecovered command.
    expect(report.unrecovered).toEqual(["cf dev", "cf d1 migrations apply"]);
    expect(report.wranglerCalls).toBe(1);
    expect(report.buildRuns).toBe(3);
    expect(report.actionSuccessRate).toBeCloseTo(2 / 7, 10);
    expect(report.frictionPenalties).toEqual({
      inventedSyntax: 16,
      unrecovered: 24,
      wrangler: 6,
      retries: 6,
      helpChains: 0,
    });
    expect(report.frictionScore).toBe(48);
    expect(report.commands[0]).toMatchObject({
      command: "build",
      calls: 3,
      failures: 2,
      attemptsBeforeSuccess: 2,
    });
  });

  it("notes when the agent looked things up before guessing, and caps penalties", () => {
    const report = analyzeCliUsage([
      inv("cli search apply-d1-migrations", 0),
      ...Array.from({ length: 9 }, () => inv("d1 migrate", 1, UNKNOWN_CMD)),
      ...Array.from({ length: 12 }, () => inv("d1 --help", 0)),
    ]);
    expect(report.discoveredBeforeGuessing).toBe(true);
    expect(report.frictionPenalties.inventedSyntax).toBe(40);
    expect(report.frictionPenalties.helpChains).toBe(6);
    expect(report.frictionScore).toBe(54);
  });

  it("returns an empty report for a session that never touched the CLI", () => {
    const report = analyzeCliUsage([]);
    expect(report.invocations).toBe(0);
    expect(report.actionSuccessRate).toBeNull();
    expect(report.firstGreenBuildMs).toBeNull();
    expect(report.frictionScore).toBe(100);
  });

  it("ranks commands by how many sessions they tripped up", () => {
    const smooth = analyzeCliUsage([inv("build", 0), inv("d1 migrations apply x", 0)]);
    const rough = analyzeCliUsage([
      inv("build", 0),
      inv("d1 migrations apply x", 1),
      inv("d1 migrations apply x", 0),
    ]);
    const stuck = analyzeCliUsage([inv("build", 0), inv("d1 migrations apply x", 1)]);
    const ranked = rankCommandFriction([smooth, rough, stuck]);
    expect(ranked[0]).toMatchObject({
      command: "d1 migrations apply",
      sessions: 3,
      sessionsWithFailure: 2,
      neverSucceeded: 1,
    });
    expect(ranked[0].failureRate).toBeCloseTo(2 / 4, 10);
    expect(ranked[1]).toMatchObject({ command: "build", sessionsWithFailure: 0 });
  });
});

describe("CLI recorder", () => {
  const root = mkdtempSync(join(tmpdir(), "flare-bench-rec-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** A stand-in `cf` package: prints its token, echoes to stderr, exits with argv[2]. */
  function fakeWorkspace(name: string): string {
    const ws = join(root, name);
    const bin = join(ws, "node_modules", "cf", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(ws, "node_modules", "cf", "package.json"),
      JSON.stringify({ name: "cf", type: "module" }),
    );
    writeFileSync(
      join(bin, "cf"),
      `#!/usr/bin/env node
console.log("token=" + (process.env.CLOUDFLARE_API_TOKEN ?? "unset"));
console.error("Unknown command: " + process.argv[3]);
process.exit(Number(process.argv[2] ?? 0));
`,
      { mode: 0o755 },
    );
    return ws;
  }

  it("records invocations through NODE_OPTIONS and forces an offline token", () => {
    const ws = fakeWorkspace("env");
    const logFile = join(root, "env.jsonl");
    const env = recorderEnv({ logFile, offline: true, nodeOptions: "--no-warnings" });
    expect(env.NODE_OPTIONS).toMatch(/^--no-warnings --require=.*recorder\.cjs$/);

    const proc = spawnSync(
      "node",
      [join(ws, "node_modules/cf/bin/cf"), "3", "publish", "--token", "s3cret"],
      {
        encoding: "utf8",
        env: { ...process.env, ...env, CLOUDFLARE_API_TOKEN: "real-token" },
      },
    );
    expect(proc.status).toBe(3);
    expect(proc.stdout).toContain("token=flare-bench-offline");

    const [call] = readCliLog(logFile);
    expect(call).toMatchObject({
      tool: "cf",
      argv: ["3", "publish", "--token", "[redacted]"],
      exitCode: 3,
      nested: false,
    });
    expect(call.stderrTail).toContain("Unknown command: publish");
    expect(call.durationMs).toBeGreaterThanOrEqual(0);
    expect(readFileSync(logFile, "utf8")).not.toContain("s3cret");
  });

  it("ignores Node processes that are not a Cloudflare CLI", () => {
    const logFile = join(root, "other.jsonl");
    const proc = spawnSync("node", ["-e", "process.exit(0)"], {
      encoding: "utf8",
      env: { ...process.env, ...recorderEnv({ logFile }) },
    });
    expect(proc.status).toBe(0);
    expect(readCliLog(logFile)).toEqual([]);
  });

  it("wraps a workspace-local cf so plain invocations are recorded", () => {
    const ws = fakeWorkspace("wrapped");
    const logFile = join(root, "wrapped.jsonl");
    expect(isPrivateNodeModules(ws)).toBe(true);
    expect(installRecorderWrapper(ws, { logFile, offline: true })).toBe(true);
    // idempotent
    expect(installRecorderWrapper(ws, { logFile, offline: true })).toBe(true);

    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.FLARE_BENCH_CLI_LOG;
    delete env.FLARE_BENCH_CF_OFFLINE;
    const proc = spawnSync(join(ws, "node_modules/cf/bin/cf"), ["0", "build"], {
      encoding: "utf8",
      env,
    });
    expect(proc.status).toBe(0);
    expect(proc.stdout).toContain("token=flare-bench-offline");
    const calls = readCliLog(logFile);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ tool: "cf", argv: ["0", "build"], exitCode: 0 });
  });

  /** A workspace whose `cf` and `vite` say which registry they were given, and with what arguments. */
  function registryWorkspace(name: string): string {
    const ws = join(root, name);
    for (const [pkg, file] of [
      ["cf", "cf"],
      ["vite", "vite.js"],
    ]) {
      const bin = join(ws, "node_modules", pkg, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(ws, "node_modules", pkg, "package.json"), JSON.stringify({ name: pkg, type: "module" }));
      writeFileSync(
        join(bin, file),
        `#!/usr/bin/env node
console.log("registry=" + (process.env.CLOUDFLARE_DEV_REGISTRY_PATH ?? "unset") + " args=" + process.argv.slice(2).join(","));
process.exit(process.argv.includes("--fail") ? 7 : 0);
`,
        { mode: 0o755 },
      );
    }
    return ws;
  }

  it("gives a wrapped workspace's cf and vite a dev registry of the workspace's own", () => {
    const ws = registryWorkspace("registry");
    const own = join(realpathSync(ws), "node_modules", ".flare-bench", "dev-registry");
    expect(installRecorderWrapper(ws, { logFile: join(root, "registry.jsonl"), offline: true, ownDevRegistry: true })).toBe(true);
    expect(installDevRegistryWrapper(ws)).toBe(true);
    // idempotent
    expect(installDevRegistryWrapper(ws)).toBe(true);

    const run = (bin: string, args: string[], extra: Record<string, string> = {}) => {
      const env: Record<string, string | undefined> = { ...process.env, ...extra };
      delete env.NODE_OPTIONS;
      if (!("FLARE_BENCH_DEV_REGISTRY" in extra)) delete env.FLARE_BENCH_DEV_REGISTRY;
      return spawnSync(join(ws, "node_modules", bin), args, { encoding: "utf8", env });
    };
    for (const bin of ["cf/bin/cf", "vite/bin/vite.js"]) {
      // The operator's own setting is the registry every session on the machine would share. It loses.
      const plain = run(bin, ["dev", "--port", "1"], { CLOUDFLARE_DEV_REGISTRY_PATH: "/operators/own" });
      expect(plain.status, bin).toBe(0);
      expect(plain.stdout.trim(), bin).toBe(`registry=${own} args=dev,--port,1`);
      // The exit code and the arguments are the tool's.
      expect(run(bin, ["--fail"]).status, bin).toBe(7);
      // A registry the harness chose for this process is left alone: the grader's, or the one `cf dev` set for the `vite` it starts.
      const chosen = run(bin, ["preview"], { CLOUDFLARE_DEV_REGISTRY_PATH: "/the/graders", [DEV_REGISTRY_CHOSEN]: "set" });
      expect(chosen.stdout.trim(), bin).toBe("registry=/the/graders args=preview");
    }
    expect(existsSync(own)).toBe(true);
  });

  it("leaves cf's registry alone when it was not asked for one, and reports a workspace with no vite", () => {
    const ws = registryWorkspace("registry-off");
    expect(installRecorderWrapper(ws, { logFile: join(root, "registry-off.jsonl") })).toBe(true);
    const env: Record<string, string | undefined> = { ...process.env, CLOUDFLARE_DEV_REGISTRY_PATH: "/operators/own" };
    delete env.NODE_OPTIONS;
    delete env.FLARE_BENCH_DEV_REGISTRY;
    const proc = spawnSync(join(ws, "node_modules/cf/bin/cf"), ["dev"], { encoding: "utf8", env });
    expect(proc.stdout.trim()).toBe("registry=/operators/own args=dev");
    const bare = join(root, "registry-bare");
    mkdirSync(bare, { recursive: true });
    expect(installDevRegistryWrapper(bare)).toBe(false);
  });

  it("reports false when there is no local cf to wrap", () => {
    const ws = join(root, "empty");
    mkdirSync(ws, { recursive: true });
    expect(installRecorderWrapper(ws, { logFile: join(root, "x.jsonl") })).toBe(false);
    expect(isPrivateNodeModules(ws)).toBe(false);
  });

  it("treats a start with no end as a terminated process and skips torn lines", () => {
    const calls = parseCliLog(
      [
        '{"v":1,"e":"start","id":"a","parent":null,"tool":"cf","argv":["dev"],"cwd":"/w","script":null,"at":"2026-12-09T10:00:00.000Z"}',
        '{"v":1,"e":"start","id":"b","parent":"a","tool":"cf","argv":["dev"],"cwd":"/w","script":null,"at":"2026-12-09T10:00:01.000Z"}',
        '{"v":1,"e":"end","id":"b","exitCode":0,"durationMs":5,"stdoutTail":"","stderrTail":""}',
        '{"v":1,"e":"end","id":"zz","exitCo',
      ].join("\n"),
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ id: "a", exitCode: null, durationMs: null, nested: false });
    expect(calls[1]).toMatchObject({ id: "b", exitCode: 0, nested: true });
  });
});

describe("dev servers that are stopped", () => {
  it("counts a server that ran and was stopped as having recovered from an earlier failure", () => {
    const report = analyzeCliUsage([
      inv("dev --port 18793", 1, { stderrTail: "Port 18793 is already in use" }),
      inv("dev --port 27461", 137, { durationMs: 29_000 }),
    ]);
    expect(report.unrecovered).toEqual([]);
    const dev = report.commands.find((c) => c.command === "dev");
    expect(dev).toMatchObject({ calls: 2, failures: 1, attemptsBeforeSuccess: 1 });
  });

  it("still reports a server that only ever failed or died at once", () => {
    const report = analyzeCliUsage([
      inv("dev --port 18793", 1, { stderrTail: "Port 18793 is already in use" }),
      inv("dev --port 18793", 143, { durationMs: 400 }),
    ]);
    expect(report.unrecovered).toEqual(["cf dev"]);
  });

  it("does not turn a stopped server into a failure on its own", () => {
    const report = analyzeCliUsage([inv("build", 0), inv("dev", 137, { durationMs: 52_000 })]);
    expect(report.actionFailures).toBe(0);
    expect(report.unrecovered).toEqual([]);
  });
});

