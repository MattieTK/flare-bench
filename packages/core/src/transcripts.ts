/**
 * Transcript parsers: turn a harness's machine-readable session log into the
 * normalized `AgentTelemetry` record plus the facts needed to audit the arm the
 * session ran in (which plugins, skills and MCP servers were actually loaded).
 *
 * These are pure functions over the transcript text so the same code grades a
 * session on the runner, re-parses an uploaded transcript in the Worker, and
 * runs against fixtures in tests.
 */

import {
  emptyTokenUsage,
  estimateAgentCostUsd,
  resolveModel,
  type AgentExit,
  type AgentTelemetry,
  type TokenUsage,
} from "./experiment.ts";

export interface TranscriptPlugin {
  name: string;
  source: string;
  version?: string;
}

/** What the harness said it loaded at session start. */
export interface TranscriptSession {
  /** Model id as resolved by the harness (an alias like `sonnet` is expanded). */
  model: string | null;
  harnessVersion: string | null;
  permissionMode: string | null;
  /** How the harness authenticated; never the credential itself. */
  authSource: string | null;
  plugins: TranscriptPlugin[];
  skillsAvailable: string[];
  mcpServers: string[];
  pluginErrors: string[];
  /** False when the harness emits no session-start event to audit. */
  hasInit: boolean;
}

export interface ParsedTranscript {
  telemetry: AgentTelemetry;
  session: TranscriptSession;
  /** Shell commands the agent ran, in order. Cross-checks the CLI recorder. */
  shellCommands: string[];
  /** Files under a skill directory that the agent opened after the listing. */
  skillFilesRead: string[];
  finalMessage: string | null;
  /** Turn count as the harness reports it (units differ per harness). */
  reportedTurns: number | null;
  /** Lines that were not valid JSON (a truncated last line after a kill is normal). */
  malformedLines: number;
  warnings: string[];
}

/** Facts only the process supervisor knows; they override transcript guesses. */
export interface TranscriptContext {
  /** Wall-clock duration measured by the runner. */
  wallMs?: number;
  /** The runner killed the session at the wall-clock budget. */
  timedOut?: boolean;
  exitCode?: number | null;
  /** Model requested for the cell; used when the transcript does not name one. */
  model?: string;
}

type Json = Record<string, unknown>;

function parseJsonLines(text: string): { events: Json[]; malformed: number } {
  const events: Json[] = [];
  let malformed = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        events.push(value as Json);
      } else {
        malformed++;
      }
    } catch {
      malformed++;
    }
  }
  return { events, malformed };
}

function obj(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function emptySession(): TranscriptSession {
  return {
    model: null,
    harnessVersion: null,
    permissionMode: null,
    authSource: null,
    plugins: [],
    skillsAvailable: [],
    mcpServers: [],
    pluginErrors: [],
    hasInit: false,
  };
}

function pushUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

/** `<anything>/skills/<skill>/<file>` → `<skill>/<file>`, else null. */
function skillFileOf(path: string): string | null {
  const m = path.match(/(?:^|\/)skills\/([^/\s'"]+)\/([^\s'"]+)/);
  return m ? `${m[1]}/${m[2]}` : null;
}

function priceSession(
  tokens: TokenUsage | null,
  model: string | null,
): Pick<AgentTelemetry, "costUsd" | "costSource"> {
  if (!tokens || !model) return { costUsd: null, costSource: "none" };
  const usd = estimateAgentCostUsd(tokens, resolveModel(model).pricing);
  return usd === null
    ? { costUsd: null, costSource: "none" }
    : { costUsd: usd, costSource: "token-estimate" };
}

/* ------------------------------------------------------------------------- *
 * Claude Code: `claude -p --output-format stream-json --verbose`
 * ------------------------------------------------------------------------- */

const CLAUDE_BUDGET_SUBTYPES = new Set([
  "error_max_turns",
  "error_max_budget_usd",
]);

function claudeUsage(usage: Json | null): TokenUsage {
  return {
    input: num(usage?.input_tokens),
    output: num(usage?.output_tokens),
    cacheRead: num(usage?.cache_read_input_tokens),
    cacheWrite: num(usage?.cache_creation_input_tokens),
  };
}

/** The model name Claude Code gives a message it wrote itself. */
const SYNTHETIC_MODEL = "<synthetic>";

/**
 * Parses a Claude Code stream-json transcript.
 *
 * Totals come from the final `result` event. Claude Code emits one `assistant`
 * event per content block, each repeating the whole message's `usage`, so
 * summing those double counts; when no `result` exists (the session was
 * killed) usage is summed once per `message.id` and flagged as a lower bound.
 */
export function parseClaudeCodeTranscript(
  text: string,
  ctx: TranscriptContext = {},
): ParsedTranscript {
  const { events, malformed } = parseJsonLines(text);
  const warnings: string[] = [];
  const session = emptySession();
  const shellCommands: string[] = [];
  const skillFilesRead: string[] = [];
  const skillsInvoked: string[] = [];
  const toolCallsByName: Record<string, number> = {};
  const seenToolUse = new Set<string>();
  const usageByMessage = new Map<string, TokenUsage>();
  let result: Json | null = null;
  let lastAssistantText: string | null = null;
  let refused = false;
  let firstTs: number | null = null;
  let lastTs: number | null = null;

  for (const ev of events) {
    const ts = Date.parse(str(ev.timestamp) ?? str(ev.written_at) ?? "");
    if (Number.isFinite(ts)) {
      firstTs ??= ts;
      lastTs = ts;
    }

    if (ev.type === "system" && ev.subtype === "init") {
      session.hasInit = true;
      session.model = str(ev.model);
      session.harnessVersion = str(ev.claude_code_version);
      session.permissionMode = str(ev.permissionMode);
      session.authSource = str(ev.apiKeySource);
      session.skillsAvailable = arr(ev.skills).filter(
        (s): s is string => typeof s === "string",
      );
      session.mcpServers = arr(ev.mcp_servers)
        .map((s) => str(obj(s)?.name))
        .filter((s): s is string => s !== null);
      session.plugins = arr(ev.plugins).flatMap((p) => {
        const plugin = obj(p);
        const name = str(plugin?.name);
        if (!plugin || !name) return [];
        return [
          {
            name,
            source: str(plugin.source) ?? "",
            ...(str(plugin.version) ? { version: str(plugin.version)! } : {}),
          },
        ];
      });
      session.pluginErrors = arr(ev.plugin_errors).map((e) =>
        typeof e === "string" ? e : JSON.stringify(e),
      );
      continue;
    }

    if (ev.type === "result") {
      // A result can be followed by more turns (background notifications);
      // the last one carries the session totals.
      result = ev;
      continue;
    }

    if (ev.type !== "assistant") continue;
    const message = obj(ev.message);
    if (!message) continue;
    const messageId = str(message.id);
    // The CLI writes its own errors as assistant messages (an API key that
    // is not one, a provider that is down) under the model name
    // `<synthetic>`. They are the harness speaking, not a turn of the model.
    const synthetic = message.model === SYNTHETIC_MODEL || ev.is_api_error_message === true;
    if (messageId && !synthetic) usageByMessage.set(messageId, claudeUsage(obj(message.usage)));
    if (message.stop_reason === "refusal") refused = true;

    for (const raw of arr(message.content)) {
      const block = obj(raw);
      if (!block) continue;
      if (block.type === "text") {
        const t = str(block.text);
        if (t && ev.parent_tool_use_id == null) lastAssistantText = t;
        continue;
      }
      if (block.type !== "tool_use") continue;
      const id = str(block.id);
      if (id) {
        if (seenToolUse.has(id)) continue;
        seenToolUse.add(id);
      }
      const name = str(block.name) ?? "unknown";
      toolCallsByName[name] = (toolCallsByName[name] ?? 0) + 1;
      const input = obj(block.input) ?? {};
      if (name === "Bash") {
        const command = str(input.command);
        if (command) {
          shellCommands.push(command);
          const file = skillFileOf(command);
          if (file) pushUnique(skillFilesRead, file);
        }
      } else if (name === "Skill") {
        const skill = str(input.skill);
        if (skill) pushUnique(skillsInvoked, skill);
      } else if (name === "Read") {
        const file = skillFileOf(str(input.file_path) ?? "");
        if (file) pushUnique(skillFilesRead, file);
      }
    }
  }

  let tokens: TokenUsage | null = null;
  let costUsd: number | null = null;
  let costSource: AgentTelemetry["costSource"] = "none";

  if (result) {
    // `modelUsage` includes background models (e.g. the small model Claude
    // Code uses for housekeeping) that `usage` omits, and is what
    // `total_cost_usd` is computed from, so prefer it for consistency.
    const perModel = obj(result.modelUsage);
    if (perModel && Object.keys(perModel).length > 0) {
      tokens = emptyTokenUsage();
      for (const entry of Object.values(perModel)) {
        const u = obj(entry);
        tokens.input += num(u?.inputTokens);
        tokens.output += num(u?.outputTokens);
        tokens.cacheRead += num(u?.cacheReadInputTokens);
        tokens.cacheWrite += num(u?.cacheCreationInputTokens);
      }
    } else if (obj(result.usage)) {
      tokens = claudeUsage(obj(result.usage));
    }
    if (typeof result.total_cost_usd === "number") {
      costUsd = result.total_cost_usd;
      costSource = "harness";
    }
  } else if (usageByMessage.size > 0) {
    tokens = emptyTokenUsage();
    for (const u of usageByMessage.values()) {
      tokens.input += u.input;
      tokens.output += u.output;
      tokens.cacheRead += u.cacheRead;
      tokens.cacheWrite += u.cacheWrite;
    }
    warnings.push(
      "No result event: token counts are summed from per-message snapshots and are a lower bound.",
    );
  }

  if (costSource === "none") {
    ({ costUsd, costSource } = priceSession(
      tokens,
      session.model ?? ctx.model ?? null,
    ));
  }

  const subtype = result ? str(result.subtype) : null;
  let exit: AgentExit;
  let errorMessage: string | undefined;
  if (ctx.timedOut) {
    exit = "timeout";
  } else if (!result) {
    exit = "error";
    errorMessage =
      events.length === 0
        ? "Empty transcript: the harness produced no events."
        : `Session ended without a result event (exit code ${ctx.exitCode ?? "unknown"}).`;
  } else if (refused || result.stop_reason === "refusal") {
    exit = "refused";
  } else if (subtype && CLAUDE_BUDGET_SUBTYPES.has(subtype)) {
    exit = "budget-exceeded";
    errorMessage = subtype;
  } else if (subtype === "success" && result.is_error !== true) {
    exit = "completed";
  } else {
    exit = "error";
    errorMessage =
      str(result.result) ?? subtype ?? "Harness reported an error result.";
  }

  if (!session.hasInit && events.length > 0) {
    warnings.push(
      "No system/init event: loaded plugins and skills cannot be audited.",
    );
  }
  if (session.pluginErrors.length > 0) {
    warnings.push(`Plugin errors: ${session.pluginErrors.join("; ")}`);
  }

  const toolCalls = Object.values(toolCallsByName).reduce((s, n) => s + n, 0);
  const wallMs =
    ctx.wallMs ??
    (result && typeof result.duration_ms === "number"
      ? result.duration_ms
      : firstTs !== null && lastTs !== null
        ? lastTs - firstTs
        : 0);

  return {
    telemetry: {
      exit,
      wallMs,
      turns: usageByMessage.size,
      toolCalls,
      toolCallsByName,
      tokens,
      costUsd,
      costSource,
      skillsInvoked,
      ...(session.harnessVersion
        ? { harnessVersion: session.harnessVersion }
        : {}),
      ...(errorMessage ? { errorMessage: errorMessage.slice(0, 500) } : {}),
    },
    session,
    shellCommands,
    skillFilesRead,
    finalMessage: (result ? str(result.result) : null) ?? lastAssistantText,
    reportedTurns:
      result && typeof result.num_turns === "number" ? result.num_turns : null,
    malformedLines: malformed,
    warnings,
  };
}

/* ------------------------------------------------------------------------- *
 * Codex CLI: `codex exec --json`
 * ------------------------------------------------------------------------- */

/** Codex wraps every command as `<shell> -lc '<script>'`; return the script. */
export function unwrapShellCommand(command: string): string {
  const m = command.match(/^(?:\/\S+\/)?(?:bash|zsh|sh)\s+-l?c\s+([\s\S]+)$/);
  if (!m) return command;
  const body = m[1].trim();
  if (body.length >= 2 && body.startsWith("'") && body.endsWith("'")) {
    return body.slice(1, -1).replace(/'\\''/g, "'").replace(/'"'"'/g, "'");
  }
  if (body.length >= 2 && body.startsWith('"') && body.endsWith('"')) {
    return body.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  }
  return body;
}

/**
 * Parses a `codex exec --json` transcript.
 *
 * Codex reports far less than Claude Code: no session-start event, no cost, no
 * turn count and no skill event. Turns are approximated as the number of agent
 * messages, cost is estimated from tokens when the model has published rates,
 * and skill use is inferred from commands that read a `SKILL.md`.
 */
export function parseCodexTranscript(
  text: string,
  ctx: TranscriptContext = {},
): ParsedTranscript {
  const { events, malformed } = parseJsonLines(text);
  const warnings: string[] = [];
  const session = emptySession();
  session.model = ctx.model ?? null;
  const shellCommands: string[] = [];
  const skillFilesRead: string[] = [];
  const skillsInvoked: string[] = [];
  const toolCallsByName: Record<string, number> = {};
  const tokens = emptyTokenUsage();
  let sawUsage = false;
  let agentMessages = 0;
  let finalMessage: string | null = null;
  let turnCompleted = false;
  let failure: string | null = null;

  for (const ev of events) {
    const type = str(ev.type);
    if (type === "turn.completed") {
      turnCompleted = true;
      const usage = obj(ev.usage);
      if (usage) {
        sawUsage = true;
        const cached = num(usage.cached_input_tokens);
        // `input_tokens` includes the cached portion; split it out so the
        // cache-read rate applies to the right share.
        tokens.input += Math.max(0, num(usage.input_tokens) - cached);
        tokens.cacheRead += cached;
        tokens.cacheWrite += num(usage.cache_write_input_tokens);
        tokens.output += num(usage.output_tokens);
      }
      continue;
    }
    if (type === "turn.failed" || type === "error") {
      const err = obj(ev.error);
      failure = str(err?.message) ?? str(ev.message) ?? "Codex reported a failure.";
      continue;
    }
    if (type !== "item.completed") continue;
    const item = obj(ev.item);
    if (!item) continue;
    const itemType = str(item.type) ?? "unknown";
    if (itemType === "agent_message") {
      agentMessages++;
      finalMessage = str(item.text) ?? finalMessage;
      continue;
    }
    if (itemType === "reasoning") continue;
    toolCallsByName[itemType] = (toolCallsByName[itemType] ?? 0) + 1;
    if (itemType === "command_execution") {
      const command = str(item.command);
      if (!command) continue;
      const script = unwrapShellCommand(command);
      shellCommands.push(script);
      const file = skillFileOf(script);
      if (file) {
        pushUnique(skillFilesRead, file);
        if (/(^|\/)SKILL\.md$/.test(file)) {
          pushUnique(skillsInvoked, file.split("/")[0]);
        }
      }
    }
  }

  let exit: AgentExit;
  let errorMessage: string | undefined;
  if (ctx.timedOut) {
    exit = "timeout";
  } else if (failure) {
    exit = "error";
    errorMessage = failure;
  } else if (turnCompleted) {
    exit = "completed";
  } else {
    exit = "error";
    errorMessage =
      events.length === 0
        ? "Empty transcript: the harness produced no events."
        : `Session ended without turn.completed (exit code ${ctx.exitCode ?? "unknown"}).`;
  }

  if (events.length > 0) {
    warnings.push(
      "Codex emits no session-start event: loaded skills cannot be audited from the transcript.",
    );
  }

  const usage = sawUsage ? tokens : null;
  const toolCalls = Object.values(toolCallsByName).reduce((s, n) => s + n, 0);

  return {
    telemetry: {
      exit,
      wallMs: ctx.wallMs ?? 0,
      turns: agentMessages,
      toolCalls,
      toolCallsByName,
      tokens: usage,
      ...priceSession(usage, session.model),
      skillsInvoked,
      ...(errorMessage ? { errorMessage: errorMessage.slice(0, 500) } : {}),
    },
    session,
    shellCommands,
    skillFilesRead,
    finalMessage,
    reportedTurns: null,
    malformedLines: malformed,
    warnings,
  };
}

/* ------------------------------------------------------------------------- *
 * Arm audit
 * ------------------------------------------------------------------------- */

export interface ArmExpectation {
  /** Plugins that must be loaded, by name (empty for the skills-off arm). */
  plugins: string[];
  /**
   * Skill name prefixes that mark a guidance bundle, e.g. `cloudflare:`. In the
   * skills-on arm at least one skill per prefix must be listed; in the
   * skills-off arm none may be.
   */
  skillPrefixes: string[];
  /**
   * Case-insensitive substrings that must not appear in any listed skill name
   * in the skills-off arm (e.g. `cloudflare`). Catches guidance that arrives
   * under another namespace, such as an account-synced skill.
   */
  leakPatterns?: string[];
  /** Whether the bundle should be present (on) or absent (off). */
  present: boolean;
}

export interface ArmAudit {
  ok: boolean;
  /** False when the harness gives nothing to audit; `ok` is then vacuous. */
  audited: boolean;
  problems: string[];
}

/**
 * Checks that a session ran in the arm it was assigned to. A skills-off cell
 * that silently picked up a user plugin, or a skills-on cell whose plugin
 * failed to load, would poison the comparison, so the runner marks such cells
 * invalid rather than scoring them.
 */
export function auditArm(
  session: TranscriptSession,
  expect: ArmExpectation,
): ArmAudit {
  if (!session.hasInit) return { ok: true, audited: false, problems: [] };
  const problems: string[] = [];
  const external = session.plugins.filter((p) => !p.source.endsWith("@builtin"));

  if (session.mcpServers.length > 0) {
    problems.push(`MCP servers attached: ${session.mcpServers.join(", ")}`);
  }
  if (session.pluginErrors.length > 0) {
    problems.push(`plugin errors: ${session.pluginErrors.join("; ")}`);
  }

  if (expect.present) {
    for (const name of expect.plugins) {
      if (!external.some((p) => p.name === name)) {
        problems.push(`expected plugin "${name}" was not loaded`);
      }
    }
    for (const prefix of expect.skillPrefixes) {
      if (!session.skillsAvailable.some((s) => s.startsWith(prefix))) {
        problems.push(`no skill with prefix "${prefix}" was listed`);
      }
    }
    const unexpected = external.filter((p) => !expect.plugins.includes(p.name));
    if (unexpected.length > 0) {
      problems.push(
        `unexpected plugins: ${unexpected.map((p) => p.name).join(", ")}`,
      );
    }
  } else {
    if (external.length > 0) {
      problems.push(
        `skills-off arm loaded plugins: ${external.map((p) => p.name).join(", ")}`,
      );
    }
    const patterns = (expect.leakPatterns ?? []).map((p) => p.toLowerCase());
    const leaked = session.skillsAvailable.filter(
      (s) =>
        expect.skillPrefixes.some((prefix) => s.startsWith(prefix)) ||
        patterns.some((p) => s.toLowerCase().includes(p)),
    );
    if (leaked.length > 0) {
      problems.push(
        `skills-off arm listed guidance skills: ${leaked.slice(0, 5).join(", ")}${leaked.length > 5 ? ` (+${leaked.length - 5} more)` : ""}`,
      );
    }
  }

  return { ok: problems.length === 0, audited: true, problems };
}
