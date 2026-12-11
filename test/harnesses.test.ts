import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  auditArm,
  EVAL_TASKS,
  parseClaudeCodeTranscript,
  parseCodexTranscript,
  unwrapShellCommand,
} from "@flare-bench/core";
import {
  armExpectationFor,
  BRIEF_RULES,
  buildTaskBrief,
  claudeCodeAdapter,
  codexAdapter,
  getHarnessAdapter,
  installSkillsDirectory,
  resolveSkillBundle,
  resolveSkillsVariant,
  runHarnessSession,
  sessionInvalidReasons,
  SKILL_BUNDLES,
  SKILLS_REF_MARKER,
  type HarnessSessionResult,
  type ResolvedSkillBundle,
} from "@flare-bench/eval-harness";

const FIXTURES = resolve(import.meta.dirname, "fixtures");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
const FAKE_BIN = join(FIXTURES, "bin", "fake-harness.mjs");

const tmpRoot = mkdtempSync(join(tmpdir(), "flare-bench-harness-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

/** A local stand-in for the pinned Cloudflare skills checkout. */
function fakeBundleDir(ref = SKILL_BUNDLES["cloudflare-skills"].ref): string {
  const dir = mkdtempSync(join(tmpRoot, "skills-"));
  for (const name of ["cf-cli", "durable-objects"]) {
    mkdirSync(join(dir, "skills", name, "references"), { recursive: true });
    writeFileSync(join(dir, "skills", name, "SKILL.md"), `# ${name}\n`);
    writeFileSync(join(dir, "skills", name, "references", "notes.md"), "notes\n");
  }
  mkdirSync(join(dir, "skills", "not-a-skill"));
  writeFileSync(join(dir, ".mcp.json"), "{}");
  writeFileSync(join(dir, SKILLS_REF_MARKER), `${ref}\n`);
  return dir;
}

function resolvedBundle(): ResolvedSkillBundle {
  return resolveSkillBundle("cloudflare-skills", {
    cacheDir: join(tmpRoot, "cache"),
    localDirs: { "cloudflare-skills": fakeBundleDir() },
  });
}

describe("Claude Code transcript", () => {
  const parsed = parseClaudeCodeTranscript(fixture("claude-code-skills-on.jsonl"));

  it("takes totals from the result event", () => {
    expect(parsed.telemetry.exit).toBe("completed");
    expect(parsed.telemetry.costUsd).toBeCloseTo(0.0584148, 7);
    expect(parsed.telemetry.costSource).toBe("harness");
    expect(parsed.telemetry.wallMs).toBe(2697);
    expect(parsed.reportedTurns).toBe(4);
    expect(parsed.telemetry.harnessVersion).toBe("2.1.339");
    expect(parsed.finalMessage).toContain("hello.txt");
  });

  it("includes background-model tokens so tokens match the reported cost", () => {
    // main model: 4 in / 249 out; housekeeping model: 1223 in / 24 out
    expect(parsed.telemetry.tokens).toEqual({
      input: 1227,
      output: 273,
      cacheRead: 33665,
      cacheWrite: 13104,
    });
  });

  it("counts model responses and tool calls once per id", () => {
    // Two tool_use blocks arrive as two assistant events sharing a message id.
    expect(parsed.telemetry.turns).toBe(2);
    expect(parsed.telemetry.toolCalls).toBe(2);
    expect(parsed.telemetry.toolCallsByName).toEqual({ Bash: 1, Skill: 1 });
    expect(parsed.shellCommands).toEqual(["printf 'hi\\n' > hello.txt && ls"]);
  });

  it("records invoked skills and the session's loaded plugins", () => {
    expect(parsed.telemetry.skillsInvoked).toEqual(["cloudflare:cf-cli"]);
    expect(parsed.session.model).toBe("claude-sonnet-5-5");
    expect(parsed.session.mcpServers).toEqual([]);
    expect(parsed.session.plugins.find((p) => p.name === "cloudflare")).toEqual({
      name: "cloudflare",
      source: "cloudflare@inline",
      version: "1.0.4",
    });
    expect(
      parsed.session.skillsAvailable.filter((s) => s.startsWith("cloudflare:")),
    ).toHaveLength(25);
  });

  it("does not double count duplicated usage when the session was killed", () => {
    const lines = fixture("claude-code-skills-on.jsonl").trim().split("\n");
    const killed = `${lines.slice(0, -1).join("\n")}\n{"type":"assistant","mess`;
    const res = parseClaudeCodeTranscript(killed, { timedOut: true, wallMs: 60_000 });
    expect(res.telemetry.exit).toBe("timeout");
    expect(res.telemetry.wallMs).toBe(60_000);
    expect(res.malformedLines).toBe(1);
    // msg A (cache write 9917, read 11874) + msg B (3187 / 21791), each once.
    expect(res.telemetry.tokens?.cacheWrite).toBe(9917 + 3187);
    expect(res.telemetry.tokens?.cacheRead).toBe(11874 + 21791);
    expect(res.telemetry.costSource).toBe("token-estimate");
    expect(res.telemetry.costUsd).toBeGreaterThan(0);
    expect(res.warnings.join(" ")).toMatch(/lower bound/);
  });

  it("maps harness budget stops and errors to exits", () => {
    const base = fixture("claude-code-skills-on.jsonl").trim().split("\n");
    const withResult = (patch: Record<string, unknown>) => {
      const result = { ...JSON.parse(base.at(-1)!), ...patch };
      return [...base.slice(0, -1), JSON.stringify(result)].join("\n");
    };
    expect(
      parseClaudeCodeTranscript(withResult({ subtype: "error_max_turns", is_error: true }))
        .telemetry.exit,
    ).toBe("budget-exceeded");
    expect(
      parseClaudeCodeTranscript(
        withResult({ subtype: "error_max_budget_usd", is_error: true }),
      ).telemetry.exit,
    ).toBe("budget-exceeded");
    expect(
      parseClaudeCodeTranscript(
        withResult({ subtype: "error_during_execution", is_error: true }),
      ).telemetry.exit,
    ).toBe("error");
    expect(
      parseClaudeCodeTranscript(withResult({ stop_reason: "refusal" })).telemetry.exit,
    ).toBe("refused");
    const empty = parseClaudeCodeTranscript("", { exitCode: 1 });
    expect(empty.telemetry.exit).toBe("error");
    expect(empty.telemetry.errorMessage).toMatch(/no events/);
    expect(empty.telemetry.tokens).toBeNull();
    expect(empty.telemetry.costSource).toBe("none");
  });

  it("notes skill reference files the agent opened", () => {
    const read = JSON.stringify({
      type: "assistant",
      message: {
        id: "msg_x",
        content: [
          {
            type: "tool_use",
            id: "toolu_x",
            name: "Read",
            input: {
              file_path: "/opt/cloudflare-skills/skills/durable-objects/references/rules.md",
            },
          },
        ],
      },
    });
    const res = parseClaudeCodeTranscript(read);
    expect(res.skillFilesRead).toEqual(["durable-objects/references/rules.md"]);
  });
});

describe("a Claude Code session that never reached its model", () => {
  // The pinned CLI (2.1.337) run in a cell container with a key that is not
  // one: a start event, the CLI's own error as an assistant message, a result.
  const parsed = parseClaudeCodeTranscript(fixture("claude-code-invalid-key.jsonl"));

  it("is an error that says why", () => {
    expect(parsed.telemetry.exit).toBe("error");
    expect(parsed.telemetry.errorMessage).toBe("Invalid API key · Fix external API key");
    expect(parsed.session.hasInit).toBe(true);
    expect(parsed.session.authSource).toBe("ANTHROPIC_API_KEY");
  });

  it("counts no turn: the message in it is the harness's, not the model's", () => {
    // The CLI itself reports num_turns: 1 for this.
    expect(parsed.reportedTurns).toBe(1);
    expect(parsed.telemetry.turns).toBe(0);
    expect(parsed.telemetry.toolCalls).toBe(0);
  });

  it("is not counted for its variant", () => {
    const reasons = sessionInvalidReasons({
      audit: { ok: true, audited: true, problems: [] },
      telemetry: parsed.telemetry,
    } as unknown as HarnessSessionResult);
    expect(reasons).toEqual(["The session produced no model turn (Invalid API key · Fix external API key)."]);
  });

  it("still counts the turns a session had before its provider failed", () => {
    const lines = fixture("claude-code-skills-on.jsonl").trimEnd().split("\n");
    const error = fixture("claude-code-invalid-key.jsonl").trimEnd().split("\n")[1];
    const result = lines.pop()!;
    const withError = parseClaudeCodeTranscript([...lines, error, result].join("\n"));
    expect(withError.telemetry.turns).toBe(2);
  });
});

describe("Codex transcript", () => {
  const parsed = parseCodexTranscript(fixture("codex-exec.jsonl"), {
    wallMs: 4200,
    model: "gpt-6-luna",
  });

  it("normalizes the little Codex reports", () => {
    expect(parsed.telemetry.exit).toBe("completed");
    expect(parsed.telemetry.wallMs).toBe(4200);
    expect(parsed.telemetry.turns).toBe(2);
    expect(parsed.telemetry.toolCallsByName).toEqual({ command_execution: 1 });
    // input_tokens includes the cached share: 39328 - 22784 uncached.
    expect(parsed.telemetry.tokens).toEqual({
      input: 16544,
      output: 121,
      cacheRead: 22784,
      cacheWrite: 0,
    });
    expect(parsed.finalMessage).toContain("cf cli search");
    expect(parsed.session.hasInit).toBe(false);
  });

  it("refuses to invent a cost for a model without published rates", () => {
    expect(parsed.telemetry.costUsd).toBeNull();
    expect(parsed.telemetry.costSource).toBe("none");
  });

  it("unwraps the login-shell wrapper around commands", () => {
    expect(parsed.shellCommands).toEqual(["printf hi > hello.txt && ls"]);
    expect(unwrapShellCommand("bash -lc 'echo '\\''hi'\\'''")).toBe("echo 'hi'");
    expect(unwrapShellCommand('/bin/bash -lc "echo \\"hi\\""')).toBe('echo "hi"');
    expect(unwrapShellCommand("npx cf build")).toBe("npx cf build");
  });

  it("infers skill use from SKILL.md reads and reports failures", () => {
    const lines = [
      { type: "thread.started", thread_id: "t" },
      {
        type: "item.completed",
        item: {
          id: "i1",
          type: "command_execution",
          command: "bash -lc 'cat /home/agent/.agents/skills/cf-cli/SKILL.md'",
          exit_code: 0,
        },
      },
      { type: "turn.failed", error: { message: "stream disconnected" } },
    ];
    const res = parseCodexTranscript(lines.map((l) => JSON.stringify(l)).join("\n"));
    expect(res.telemetry.skillsInvoked).toEqual(["cf-cli"]);
    expect(res.telemetry.exit).toBe("error");
    expect(res.telemetry.errorMessage).toBe("stream disconnected");
    expect(res.telemetry.tokens).toBeNull();
  });
});

describe("arm audit", () => {
  const on = parseClaudeCodeTranscript(fixture("claude-code-skills-on.jsonl")).session;
  const off = parseClaudeCodeTranscript(fixture("claude-code-init-off.jsonl")).session;
  const bundle = resolvedBundle();

  it("accepts a clean arm on either side", () => {
    expect(auditArm(on, armExpectationFor([bundle]))).toEqual({
      ok: true,
      audited: true,
      problems: [],
    });
    expect(auditArm(off, armExpectationFor([])).ok).toBe(true);
  });

  it("rejects a skills-on cell whose plugin did not load", () => {
    const audit = auditArm(off, armExpectationFor([bundle]));
    expect(audit.ok).toBe(false);
    expect(audit.problems.join(" ")).toMatch(/"cloudflare" was not loaded/);
  });

  it("rejects a skills-off cell that picked up the plugin", () => {
    const audit = auditArm(on, armExpectationFor([]));
    expect(audit.ok).toBe(false);
    expect(audit.problems.join(" ")).toMatch(/loaded plugins: cloudflare/);
  });

  it("rejects operator-account contamination in the skills-off arm", () => {
    const host = {
      ...off,
      mcpServers: ["plugin:tracker:issues"],
      plugins: [...off.plugins, { name: "tracker", source: "tracker@synced" }],
      skillsAvailable: [...off.skillsAvailable, "account-skills:cloudflare-workers-deploy"],
    };
    const audit = auditArm(host, armExpectationFor([]));
    expect(audit.ok).toBe(false);
    expect(audit.problems).toHaveLength(3);
    expect(audit.problems.join(" ")).toMatch(/MCP servers attached/);
    expect(audit.problems.join(" ")).toMatch(/cloudflare-workers-deploy/);
  });

  it("is explicit when there is nothing to audit", () => {
    const codex = parseCodexTranscript(fixture("codex-exec.jsonl")).session;
    expect(auditArm(codex, armExpectationFor([]))).toEqual({
      ok: true,
      audited: false,
      problems: [],
    });
  });
});

describe("skills bundles", () => {
  it("pins bundles to a full commit", () => {
    for (const bundle of Object.values(SKILL_BUNDLES)) {
      expect(bundle.ref).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  it("verifies a local checkout against the pin", () => {
    const good = resolvedBundle();
    expect(good.verified).toBe(true);
    expect(good.skillNames).toEqual(["cf-cli", "durable-objects"]);

    const stale = resolveSkillBundle("cloudflare-skills", {
      cacheDir: join(tmpRoot, "cache"),
      localDirs: { "cloudflare-skills": fakeBundleDir("f".repeat(40)) },
    });
    expect(stale.verified).toBe(false);
  });

  it("resolves variants and never clones in offline mode", () => {
    const opts = { cacheDir: join(tmpRoot, "empty-cache"), offline: true };
    expect(resolveSkillsVariant("none", opts)).toEqual([]);
    expect(() => resolveSkillsVariant("cloudflare", opts)).toThrow(/not cached/);
    expect(() => resolveSkillsVariant("nope", opts)).toThrow(/Unknown skills variant/);
  });

  it("installs only skill folders, leaving the MCP config behind", () => {
    const target = join(mkdtempSync(join(tmpRoot, "home-")), ".agents", "skills");
    expect(installSkillsDirectory(resolvedBundle(), target)).toEqual([
      "cf-cli",
      "durable-objects",
    ]);
    expect(existsSync(join(target, "cf-cli", "references", "notes.md"))).toBe(true);
    expect(existsSync(join(target, "not-a-skill"))).toBe(false);
    expect(existsSync(join(target, "..", ".mcp.json"))).toBe(false);
  });
});

describe("harness commands", () => {
  const base = {
    prompt: "build it",
    model: "claude-sonnet-5-5",
    budget: { maxWallMs: 60_000, maxTurns: 40, maxCostUsd: 5 },
    homeDir: "/sessions/c1/home",
  };

  it("builds the isolated Claude Code command for the skills-off arm", () => {
    const cmd = claudeCodeAdapter.buildCommand({ ...base, bundles: [], isolation: "home" });
    expect(cmd.args.slice(0, 4)).toEqual(["-p", "build it", "--model", "claude-sonnet-5-5"]);
    expect(cmd.args[cmd.promptArgIndex]).toBe("build it");
    const settingSources = cmd.args.indexOf("--setting-sources");
    expect(cmd.args[settingSources + 1]).toBe("");
    for (const flag of [
      "--strict-mcp-config",
      "--no-session-persistence",
      "--dangerously-skip-permissions",
      "--verbose",
    ]) {
      expect(cmd.args).toContain(flag);
    }
    expect(cmd.args).not.toContain("--bare");
    expect(cmd.args).not.toContain("--plugin-dir");
    expect(cmd.args.join(" ")).toContain("--max-turns 40");
    expect(cmd.args.join(" ")).toContain("--max-budget-usd 5");
    expect(cmd.env.CLAUDE_CONFIG_DIR).toBe("/sessions/c1/home/.claude");
  });

  it("differs between arms only by the plugin directory", () => {
    const bundle = resolvedBundle();
    const off = claudeCodeAdapter.buildCommand({ ...base, bundles: [], isolation: "flags" });
    const on = claudeCodeAdapter.buildCommand({
      ...base,
      bundles: [bundle],
      isolation: "flags",
    });
    expect(on.args).toEqual([...off.args, "--plugin-dir", bundle.dir]);
    expect(on.env).toEqual(off.env);
    expect(on.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it("omits budget flags that were not set", () => {
    const cmd = claudeCodeAdapter.buildCommand({
      ...base,
      budget: { maxWallMs: 1000 },
      bundles: [],
      isolation: "home",
    });
    expect(cmd.args).not.toContain("--max-turns");
    expect(cmd.args).not.toContain("--max-budget-usd");
  });

  it("builds the Codex command and installs skills into the private home", () => {
    const bundle = resolvedBundle();
    const cmd = codexAdapter.buildCommand({
      ...base,
      model: "gpt-6-luna",
      bundles: [bundle],
      isolation: "home",
    });
    expect(cmd.args[0]).toBe("exec");
    expect(cmd.args[cmd.promptArgIndex]).toBe("build it");
    expect(cmd.args).toContain("--ignore-user-config");
    expect(cmd.env.CODEX_HOME).toBe("/sessions/c1/home/.codex");
    expect(cmd.installs).toEqual([
      { bundle, targetDir: "/sessions/c1/home/.agents/skills" },
    ]);
    expect(codexAdapter.isolationModes).toEqual(["home"]);
  });

  it("has adapters only for harnesses that can be run", () => {
    expect(getHarnessAdapter("claude-code")).toBe(claudeCodeAdapter);
    expect(getHarnessAdapter("reference")).toBeUndefined();
    expect(getHarnessAdapter("handoff")).toBeUndefined();
  });
});

describe("task brief", () => {
  it("is the task prompt plus harness-neutral ground rules", () => {
    const spec = EVAL_TASKS[0];
    const brief = buildTaskBrief(spec);
    expect(brief).toContain(spec.prompt.trim());
    expect(brief).toContain(BRIEF_RULES);
    // The rules must not coach: no command names, no product advice.
    expect(BRIEF_RULES).not.toMatch(/\bcf (build|dev|deploy)\b|wrangler|npx/i);
  });
});

describe("runHarnessSession", () => {
  function setup(name: string) {
    const root = mkdtempSync(join(tmpRoot, `${name}-`));
    const workspaceDir = join(root, "ws");
    mkdirSync(workspaceDir);
    return { workspaceDir, sessionDir: join(root, "session"), root };
  }
  const skillsOptions = () => ({
    cacheDir: join(tmpRoot, "cache"),
    localDirs: { "cloudflare-skills": fakeBundleDir() },
    offline: true,
  });

  it("drops host variables that are not on the allowlist", async () => {
    const { workspaceDir, sessionDir, root } = setup("ok");
    mkdirSync(sessionDir, { recursive: true });
    const envDump = join(root, "env.json");
    const res = await runHarnessSession({
      harness: "claude-code",
      model: "claude-sonnet-5-5",
      skills: "cloudflare",
      workspaceDir,
      sessionDir,
      prompt: "SECRET TASK PROMPT",
      budget: { maxWallMs: 20_000, maxTurns: 8 },
      bin: FAKE_BIN,
      skillsOptions: skillsOptions(),
      env: { FLARE_BENCH_CLI_LOG: join(root, "cli.jsonl") },
      hostEnv: {
        PATH: process.env.PATH,
        HOME: "/operator/home",
        ANTHROPIC_API_KEY: "sk-test",
        CLAUDECODE: "1",
        CLOUDFLARE_API_TOKEN: "operator-token",
        GITHUB_TOKEN: "operator-gh",
        FAKE_TRANSCRIPT: join(FIXTURES, "claude-code-skills-on.jsonl"),
        FAKE_ENV_DUMP: envDump,
      },
    });

    // The fake reads FAKE_* from its own env, which the allowlist strips, so
    // it produced no transcript: exactly what a scrubbed environment means.
    expect(res.telemetry.exit).toBe("error");
    expect(existsSync(envDump)).toBe(false);
    expect(res.isolation).toBe("home");
    expect(res.argv).toContain("<prompt>");
    expect(res.argv.join(" ")).not.toContain("SECRET TASK PROMPT");
    expect(readFileSync(join(sessionDir, "command.json"), "utf8")).not.toContain(
      "SECRET TASK PROMPT",
    );
  });

  it("passes credentials and session env but not operator secrets", async () => {
    const { workspaceDir, sessionDir, root } = setup("env");
    mkdirSync(sessionDir, { recursive: true });
    const envDump = join(root, "env.json");
    const res = await runHarnessSession({
      harness: "claude-code",
      model: "claude-sonnet-5-5",
      skills: "cloudflare",
      workspaceDir,
      sessionDir,
      prompt: "do the task",
      budget: { maxWallMs: 20_000, maxTurns: 8 },
      bin: FAKE_BIN,
      skillsOptions: skillsOptions(),
      env: {
        FLARE_BENCH_CLI_LOG: join(root, "cli.jsonl"),
        FAKE_TRANSCRIPT: join(FIXTURES, "claude-code-skills-on.jsonl"),
        FAKE_ENV_DUMP: envDump,
      },
      hostEnv: {
        PATH: process.env.PATH,
        HOME: "/operator/home",
        ANTHROPIC_API_KEY: "sk-test",
        CLAUDECODE: "1",
        CLOUDFLARE_API_TOKEN: "operator-token",
        GITHUB_TOKEN: "operator-gh",
      },
    });

    expect(res.telemetry.exit).toBe("completed");
    expect(res.telemetry.costUsd).toBeCloseTo(0.0584148, 7);
    expect(res.telemetry.skillsInvoked).toEqual(["cloudflare:cf-cli"]);
    expect(res.audit).toEqual({ ok: true, audited: true, problems: [] });
    expect(res.valid).toBe(true);
    expect(res.bundles).toEqual([
      { id: "cloudflare-skills", ref: SKILL_BUNDLES["cloudflare-skills"].ref, verified: true },
    ]);

    const seen = JSON.parse(readFileSync(envDump, "utf8")) as {
      env: Record<string, string>;
      argv: string[];
      cwd: string;
    };
    expect(seen.env.ANTHROPIC_API_KEY).toBe("sk-test");
    expect(seen.env.HOME).toBe(join(sessionDir, "home"));
    expect(seen.env.CLAUDE_CONFIG_DIR).toBe(join(sessionDir, "home", ".claude"));
    expect(seen.env.FLARE_BENCH_CLI_LOG).toBe(join(root, "cli.jsonl"));
    expect(seen.env.CF_SEND_TELEMETRY).toBe("false");
    expect(seen.env.XDG_CONFIG_HOME).toBe(join(sessionDir, "home", ".config"));
    for (const leaked of ["CLAUDECODE", "CLOUDFLARE_API_TOKEN", "GITHUB_TOKEN"]) {
      expect(seen.env[leaked]).toBeUndefined();
    }
    expect(seen.argv).toContain("do the task");
    expect(seen.argv).toContain("--plugin-dir");
    expect(seen.cwd.endsWith("/ws")).toBe(true);
  });

  it("marks a cell invalid when the assigned arm was not what ran", async () => {
    const { workspaceDir, sessionDir } = setup("contaminated");
    mkdirSync(sessionDir, { recursive: true });
    const res = await runHarnessSession({
      harness: "claude-code",
      model: "claude-sonnet-5-5",
      skills: "none",
      workspaceDir,
      sessionDir,
      prompt: "do the task",
      budget: { maxWallMs: 20_000 },
      bin: FAKE_BIN,
      skillsOptions: skillsOptions(),
      // The transcript shows the Cloudflare plugin loaded, but the cell is skills-off.
      env: { FAKE_TRANSCRIPT: join(FIXTURES, "claude-code-skills-on.jsonl") },
      hostEnv: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "sk-test" },
    });
    expect(res.telemetry.exit).toBe("completed");
    expect(res.valid).toBe(false);
    expect(res.audit.problems.join(" ")).toMatch(/loaded plugins: cloudflare/);
  });

  it("falls back to flag isolation when only a stored login is available", async () => {
    const { workspaceDir, sessionDir, root } = setup("flags");
    mkdirSync(sessionDir, { recursive: true });
    const envDump = join(root, "env.json");
    const res = await runHarnessSession({
      harness: "claude-code",
      model: "claude-sonnet-5-5",
      skills: "none",
      workspaceDir,
      sessionDir,
      prompt: "do the task",
      budget: { maxWallMs: 20_000 },
      bin: FAKE_BIN,
      skillsOptions: skillsOptions(),
      env: {
        FAKE_TRANSCRIPT: join(FIXTURES, "claude-code-init-off.jsonl"),
        FAKE_ENV_DUMP: envDump,
      },
      hostEnv: { PATH: process.env.PATH, HOME: "/operator/home" },
    });
    expect(res.isolation).toBe("flags");
    expect(res.warnings.join(" ")).toMatch(/relies on harness flags/);
    const seen = JSON.parse(readFileSync(envDump, "utf8")) as {
      env: Record<string, string>;
    };
    expect(seen.env.HOME).toBe("/operator/home");
    expect(seen.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    // No result event in an init-only transcript.
    expect(res.telemetry.exit).toBe("error");
    expect(res.telemetry.harnessVersion).toBe("2.1.339");
  });

  it("refuses isolation a harness cannot guarantee", async () => {
    const { workspaceDir, sessionDir } = setup("codex");
    await expect(
      runHarnessSession({
        harness: "codex",
        model: "gpt-6-luna",
        skills: "none",
        workspaceDir,
        sessionDir,
        prompt: "x",
        budget: { maxWallMs: 1000 },
        bin: FAKE_BIN,
        isolation: "flags",
        skillsOptions: skillsOptions(),
        hostEnv: { PATH: process.env.PATH },
      }),
    ).rejects.toThrow(/cannot guarantee a clean arm/);
    await expect(
      runHarnessSession({
        harness: "handoff",
        model: "x",
        skills: "none",
        workspaceDir,
        sessionDir,
        prompt: "x",
        budget: { maxWallMs: 1000 },
        skillsOptions: skillsOptions(),
      }),
    ).rejects.toThrow(/No CLI adapter/);
  });

  it("installs Codex skills into the private home and aliases the API key", async () => {
    const { workspaceDir, sessionDir, root } = setup("codex-on");
    mkdirSync(sessionDir, { recursive: true });
    const envDump = join(root, "env.json");
    const res = await runHarnessSession({
      harness: "codex",
      model: "gpt-6-luna",
      skills: "cloudflare",
      workspaceDir,
      sessionDir,
      prompt: "x",
      budget: { maxWallMs: 20_000 },
      bin: FAKE_BIN,
      skillsOptions: skillsOptions(),
      env: {
        FAKE_TRANSCRIPT: join(FIXTURES, "codex-exec.jsonl"),
        FAKE_ENV_DUMP: envDump,
      },
      hostEnv: { PATH: process.env.PATH, OPENAI_API_KEY: "sk-openai" },
    });
    expect(res.telemetry.exit).toBe("completed");
    expect(res.telemetry.harnessVersion).toBe("9.9.9");
    expect(res.audit.audited).toBe(false);
    expect(
      existsSync(join(sessionDir, "home", ".agents", "skills", "cf-cli", "SKILL.md")),
    ).toBe(true);
    const seen = JSON.parse(readFileSync(envDump, "utf8")) as {
      env: Record<string, string>;
    };
    expect(seen.env.CODEX_API_KEY).toBe("sk-openai");
    expect(seen.env.CODEX_HOME).toBe(join(sessionDir, "home", ".codex"));
  });

  it("interrupts, then kills, a session that exceeds its wall budget", async () => {
    const { workspaceDir, sessionDir } = setup("timeout");
    mkdirSync(sessionDir, { recursive: true });
    const started = Date.now();
    const res = await runHarnessSession({
      harness: "claude-code",
      model: "claude-sonnet-5-5",
      skills: "none",
      workspaceDir,
      sessionDir,
      prompt: "x",
      budget: { maxWallMs: 400 },
      graceMs: 300,
      bin: FAKE_BIN,
      skillsOptions: skillsOptions(),
      env: {
        FAKE_TRANSCRIPT: join(FIXTURES, "claude-code-init-off.jsonl"),
        FAKE_SLEEP_MS: "30000",
        FAKE_IGNORE_SIGINT: "1",
      },
      hostEnv: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "sk-test" },
    });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(res.timedOut).toBe(true);
    expect(res.signal).toBe("SIGKILL");
    expect(res.telemetry.exit).toBe("timeout");
    expect(res.telemetry.wallMs).toBeGreaterThanOrEqual(400);
  });
});

describe("fake harness fixture", () => {
  it("is runnable", () => {
    const proc = spawnSync(process.execPath, [FAKE_BIN, "--version"], { encoding: "utf8" });
    expect(proc.stdout).toContain("9.9.9");
  });
});
