import { join } from "node:path";
import {
  parseClaudeCodeTranscript,
  parseCodexTranscript,
  type AgentBudget,
  type HarnessId,
  type ParsedTranscript,
  type TranscriptContext,
} from "@flare-bench/core";
import type { ResolvedSkillBundle } from "./skills.ts";

/** Everything an adapter needs to build one headless session command. */
export interface HarnessCommandRequest {
  prompt: string;
  /** Model id passed verbatim to the harness. */
  model: string;
  bundles: ResolvedSkillBundle[];
  budget: AgentBudget;
  /**
   * Session-private home directory. Adapters point their config roots here so
   * nothing from the operator's account (instructions, plugins, memory)
   * reaches the agent.
   */
  homeDir: string;
  /**
   * `home`: HOME itself is the private directory (containers, or any run with
   * credentials supplied through the environment).
   * `flags`: HOME stays the operator's so a stored login can be used, and
   * isolation relies on the harness's own flags.
   */
  isolation: "home" | "flags";
  /**
   * `off` turns off the harness's own ways onto the web (search, fetch).
   * Some of them run on the model provider's side, over the same connection
   * as the model itself, so no limit on the session's network can stop them:
   * only the harness can. Set when the run confines egress to an allowlist.
   */
  webTools?: "on" | "off";
}

export interface SkillInstall {
  bundle: ResolvedSkillBundle;
  /** Directory the bundle's skill folders are copied into before the run. */
  targetDir: string;
}

export interface HarnessCommand {
  args: string[];
  /** Index of the prompt in `args`, so logs can redact it. */
  promptArgIndex: number;
  /** Variables set for the session on top of the scrubbed base environment. */
  env: Record<string, string>;
  /** Filesystem skill installs to perform before the run. */
  installs: SkillInstall[];
}

export interface HarnessAdapter {
  id: HarnessId;
  /** Default executable name, resolved on PATH unless overridden. */
  bin: string;
  /** npm package that provides the executable (for the runner image). */
  npmPackage: string;
  /** Host variables forwarded to the session if set: credentials and endpoints only. */
  authEnv: string[];
  /** `{ TARGET: SOURCE }`: set TARGET from SOURCE when only SOURCE is present. */
  authAliases?: Record<string, string>;
  /**
   * Where the harness reaches its model: the host it talks to by default, and
   * the variable that points it somewhere else (a gateway). These are what an
   * egress allowlist must let through for a session to run at all.
   */
  endpoints: Array<{ host: string; overrideEnv?: string }>;
  /** Names its web tools go by in a transcript, to check that none ran when they were off. */
  webToolNames: string[];
  /** Isolation modes the adapter can guarantee a clean skills-off arm under. */
  isolationModes: Array<"home" | "flags">;
  buildCommand(req: HarnessCommandRequest): HarnessCommand;
  parseTranscript(text: string, ctx: TranscriptContext): ParsedTranscript;
}

/**
 * Claude Code in print mode.
 *
 * `--setting-sources ""` drops user, project and local settings (and with them
 * CLAUDE.md, user plugins and user skills); `--strict-mcp-config` separately
 * drops account-level MCP connectors and the MCP server the Cloudflare plugin
 * bundles, so the skills arm measures guidance only. `--bare` is deliberately
 * not used: it also removes most tools and the skill listing, which would
 * confound the arms.
 */
export const claudeCodeAdapter: HarnessAdapter = {
  id: "claude-code",
  bin: "claude",
  npmPackage: "@anthropic-ai/claude-code",
  authEnv: [
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
  ],
  isolationModes: ["home", "flags"],
  endpoints: [{ host: "api.anthropic.com", overrideEnv: "ANTHROPIC_BASE_URL" }],
  webToolNames: ["WebSearch", "WebFetch"],
  buildCommand(req) {
    const args = [
      "-p",
      req.prompt,
      "--model",
      req.model,
      "--output-format",
      "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
    ];
    if (req.budget.maxTurns !== undefined) {
      args.push("--max-turns", String(req.budget.maxTurns));
    }
    if (req.budget.maxCostUsd !== undefined) {
      args.push("--max-budget-usd", String(req.budget.maxCostUsd));
    }
    for (const bundle of req.bundles) {
      args.push("--plugin-dir", bundle.dir);
    }
    if (req.webTools === "off") {
      // WebSearch runs on the provider's side; WebFetch would only be refused
      // by the proxy, one failed call at a time.
      args.push("--disallowedTools", "WebSearch,WebFetch");
    }
    const env: Record<string, string> = {
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      DISABLE_AUTOUPDATER: "1",
    };
    if (req.isolation === "home") {
      env.CLAUDE_CONFIG_DIR = join(req.homeDir, ".claude");
    }
    return { args, promptArgIndex: 1, env, installs: [] };
  },
  parseTranscript: parseClaudeCodeTranscript,
};

/**
 * Codex CLI in exec mode.
 *
 * Codex reads from two roots — `$CODEX_HOME` and `$HOME/.agents/skills` — and
 * `--ignore-user-config` only skips `config.toml`, so a clean skills-off arm
 * needs a private HOME. Skills are installed by copying the bundle's skill
 * folders into the private `~/.agents/skills`; the plugin route is avoided
 * because its marketplace entry is not pinned to a commit and it enables the
 * bundled MCP server.
 */
export const codexAdapter: HarnessAdapter = {
  id: "codex",
  bin: "codex",
  npmPackage: "@openai/codex",
  authEnv: ["CODEX_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
  authAliases: { CODEX_API_KEY: "OPENAI_API_KEY" },
  isolationModes: ["home"],
  endpoints: [{ host: "api.openai.com", overrideEnv: "OPENAI_BASE_URL" }],
  webToolNames: ["web_search"],
  buildCommand(req) {
    const args = [
      "exec",
      "--json",
      "--ephemeral",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "--ignore-rules",
      "--dangerously-bypass-approvals-and-sandbox",
      // Codex searches the web through the Responses API, on the provider's
      // side. The setting takes `disabled`, `cached`, `indexed` or `live`.
      ...(req.webTools === "off" ? ["-c", 'web_search="disabled"'] : []),
      "-m",
      req.model,
      req.prompt,
    ];
    return {
      args,
      promptArgIndex: args.length - 1,
      env: { CODEX_HOME: join(req.homeDir, ".codex") },
      installs: req.bundles.map((bundle) => ({
        bundle,
        targetDir: join(req.homeDir, ".agents", "skills"),
      })),
    };
  },
  parseTranscript: parseCodexTranscript,
};

const ADAPTERS: Partial<Record<HarnessId, HarnessAdapter>> = {
  "claude-code": claudeCodeAdapter,
  codex: codexAdapter,
};

export function getHarnessAdapter(id: HarnessId): HarnessAdapter | undefined {
  return ADAPTERS[id];
}

export function listHarnessAdapters(): HarnessAdapter[] {
  return Object.values(ADAPTERS);
}
