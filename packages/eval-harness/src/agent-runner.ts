import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { renderTaskPrompt, type AgentConfig, type EvalTaskSpec, type LiveRunEvent } from "@flare-bench/core";
import { resolveCfBin } from "./metrics.ts";
import { hostSandboxEnv } from "./sandbox.ts";

interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

const TOOL_SCHEMAS = [
  {
    name: "list_files",
    description: "List files in the project workspace (ignores node_modules and .cloudflare).",
    parameters: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Relative path inside workspace, default '.'" },
      },
    },
  },
  {
    name: "read_file",
    description: "Read a text file inside the workspace.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Write or overwrite a file inside the workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "run_command",
    description: "Execute a shell command inside the workspace (e.g. npx cf build, npx cf workers types, npm test).",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
  {
    name: "cf_docs_search",
    description: "Search live Cloudflare developer documentation using cf docs search.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
];

function safePath(root: string, rel: string): string {
  const abs = resolve(root, rel || ".");
  const relBack = relative(root, abs);
  if (relBack.startsWith("..") || relBack.includes("/../")) {
    throw new Error(`Path escapes workspace: ${rel}`);
  }
  return abs;
}

function executeWorkspaceTool(
  workspaceDir: string,
  name: string,
  input: Record<string, unknown>,
  sessionEnv: Record<string, string> = {},
): string {
  try {
    if (name === "list_files") {
      const target = safePath(workspaceDir, String(input.dir ?? "."));
      const files: string[] = [];
      const walk = (d: string) => {
        if (!existsSync(d)) return;
        for (const entry of readdirSync(d, { withFileTypes: true })) {
          if (entry.name === "node_modules" || entry.name === ".cloudflare" || entry.name === ".git") {
            continue;
          }
          const full = join(d, entry.name);
          if (entry.isDirectory()) walk(full);
          else files.push(relative(workspaceDir, full));
        }
      };
      walk(target);
      return JSON.stringify(files);
    }

    if (name === "read_file") {
      const full = safePath(workspaceDir, String(input.path ?? ""));
      if (!existsSync(full)) return `ERROR: file not found: ${input.path}`;
      const content = readFileSync(full, "utf8");
      return content.length > 24_000 ? content.slice(0, 24_000) + "\n...[truncated]" : content;
    }

    if (name === "write_file") {
      const full = safePath(workspaceDir, String(input.path ?? ""));
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, String(input.content ?? ""), "utf8");
      return `Wrote ${relative(workspaceDir, full)}`;
    }

    if (name === "run_command") {
      const cmd = String(input.command ?? "");
      const proc = spawnSync("bash", ["-lc", cmd], {
        cwd: workspaceDir,
        encoding: "utf8",
        env: hostSandboxEnv({ stripSecrets: true, extra: sessionEnv }),
        timeout: 60_000,
      });
      return `exit=${proc.status}\nSTDOUT:\n${(proc.stdout ?? "").slice(-6000)}\nSTDERR:\n${(proc.stderr ?? "").slice(-4000)}`;
    }

    if (name === "cf_docs_search") {
      const cfBin = resolveCfBin(workspaceDir);
      const proc = spawnSync(cfBin, ["docs", "search", String(input.query ?? "")], {
        cwd: workspaceDir,
        encoding: "utf8",
        env: hostSandboxEnv({ stripSecrets: true, extra: sessionEnv }),
        timeout: 20_000,
      });
      return (proc.stdout || proc.stderr || "").slice(0, 8000);
    }

    return `ERROR: unknown tool ${name}`;
  } catch (err) {
    return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
  }
}

export async function runAgentOnWorkspace(
  workspaceDir: string,
  task: EvalTaskSpec,
  agent: AgentConfig,
  onEvent?: (ev: LiveRunEvent) => void,
  runId = "eval",
  /** Extra environment for every process the agent starts (e.g. the CLI recorder). */
  sessionEnv: Record<string, string> = {},
): Promise<{ turns: number; durationMs: number; notes: string[] }> {
  const start = Date.now();
  const emit = (level: LiveRunEvent["level"], message: string) => {
    onEvent?.({
      runId,
      kind: "eval",
      timestamp: new Date().toISOString(),
      level,
      stage: "agent",
      targetId: task.id,
      message,
    });
  };

  if (agent.provider === "reference") {
    emit("info", "Using reference implementation (0 LLM turns).");
    return { turns: 0, durationMs: Date.now() - start, notes: ["reference"] };
  }

  const promptFile = join(workspaceDir, ".flare-bench-prompt.md");
  writeFileSync(promptFile, renderTaskPrompt(task), "utf8");

  if (agent.provider === "cli") {
    if (!agent.cliCommand) {
      throw new Error("provider='cli' requires agent.cliCommand");
    }
    emit("info", `Running external CLI agent: ${agent.cliCommand}`);
    const proc = spawnSync("bash", ["-lc", agent.cliCommand], {
      cwd: workspaceDir,
      encoding: "utf8",
      // The external agent CLI keeps its model-provider keys but loses any
      // route to the operator's Cloudflare account.
      env: hostSandboxEnv({
        extra: {
          FLARE_BENCH_TASK_ID: task.id,
          FLARE_BENCH_PROMPT_FILE: promptFile,
          ...sessionEnv,
        },
      }),
      timeout: agent.timeoutMs ?? 15 * 60 * 1000,
    });
    if (proc.status !== 0) {
      throw new Error(
        `CLI agent exited with ${proc.status}: ${(proc.stderr || proc.stdout).slice(-1500)}`,
      );
    }
    return {
      turns: 1,
      durationMs: Date.now() - start,
      notes: ["external-cli"],
    };
  }

  const maxTurns = agent.maxTurns ?? 16;
  const systemPrompt = `You are a senior Cloudflare Workers platform engineer working inside ${workspaceDir}.
Build the requested system using TypeScript, cloudflare.config.ts (cf CLI + @cloudflare/vite-plugin), and Cloudflare edge primitives.
Inspect existing files first, write production code, run \`npx cf workers types\` and \`npx cf build\` to verify compilation before finishing.`;

  if (agent.provider === "anthropic") {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("ANTHROPIC_API_KEY is required for provider='anthropic'");
    const messages: Array<Record<string, unknown>> = [
      { role: "user", content: renderTaskPrompt(task) },
    ];
    const tools = TOOL_SCHEMAS.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));

    let turns = 0;
    for (; turns < maxTurns; turns++) {
      emit("info", `Anthropic turn ${turns + 1}/${maxTurns} (${agent.model})`);
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: agent.model,
          max_tokens: 8192,
          system: systemPrompt,
          tools,
          messages,
        }),
      });
      if (!res.ok) {
        throw new Error(`Anthropic API error ${res.status}: ${await res.text()}`);
      }
      const data = (await res.json()) as {
        content: Array<{
          type: string;
          text?: string;
          id?: string;
          name?: string;
          input?: Record<string, unknown>;
        }>;
      };
      messages.push({ role: "assistant", content: data.content });

      const calls: ToolCall[] = data.content
        .filter((b) => b.type === "tool_use" && b.id && b.name)
        .map((b) => ({
          id: b.id!,
          name: b.name!,
          input: b.input ?? {},
        }));
      if (calls.length === 0) break;

      const toolResults = calls.map((call) => ({
        type: "tool_result",
        tool_use_id: call.id,
        content: executeWorkspaceTool(workspaceDir, call.name, call.input, sessionEnv),
      }));
      messages.push({ role: "user", content: toolResults });
    }
    return { turns, durationMs: Date.now() - start, notes: ["anthropic"] };
  }

  if (
    agent.provider === "openai" ||
    agent.provider === "openrouter" ||
    agent.provider === "cf-ai-gateway"
  ) {
    const endpoint =
      agent.provider === "openrouter"
        ? "https://openrouter.ai/api/v1/chat/completions"
        : agent.provider === "cf-ai-gateway"
          ? process.env.CF_AI_GATEWAY_URL || "https://api.openai.com/v1/chat/completions"
          : "https://api.openai.com/v1/chat/completions";
    const apiKey =
      agent.provider === "openrouter"
        ? process.env.OPENROUTER_API_KEY
        : process.env.OPENAI_API_KEY || process.env.CF_AI_GATEWAY_TOKEN;
    if (!apiKey) {
      throw new Error(`API key env var is missing for provider='${agent.provider}'`);
    }

    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: systemPrompt },
      { role: "user", content: renderTaskPrompt(task) },
    ];
    const tools = TOOL_SCHEMAS.map((t) => ({
      type: "function",
      function: t,
    }));

    let turns = 0;
    for (; turns < maxTurns; turns++) {
      emit("info", `${agent.provider} turn ${turns + 1}/${maxTurns} (${agent.model})`);
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: agent.model,
          messages,
          tools,
        }),
      });
      if (!res.ok) {
        throw new Error(`${agent.provider} API error ${res.status}: ${await res.text()}`);
      }
      const data = (await res.json()) as {
        choices: Array<{
          message: {
            role: string;
            content?: string | null;
            tool_calls?: Array<{
              id: string;
              function: { name: string; arguments: string };
            }>;
          };
        }>;
      };
      const msg = data.choices[0]?.message;
      if (!msg) break;
      messages.push(msg);

      const calls = msg.tool_calls ?? [];
      if (calls.length === 0) break;

      for (const call of calls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(call.function.arguments || "{}") as Record<
            string,
            unknown
          >;
        } catch {
          parsedArgs = {};
        }
        const out = executeWorkspaceTool(
          workspaceDir,
          call.function.name,
          parsedArgs,
          sessionEnv,
        );
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: out,
        });
      }
    }
    return { turns, durationMs: Date.now() - start, notes: [agent.provider] };
  }

  if (agent.provider === "google") {
    const apiKey = process.env.GOOGLE_API_KEY;
    if (!apiKey) throw new Error("GOOGLE_API_KEY is required for provider='google'");
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(agent.model)}:generateContent?key=${apiKey}`;
    const contents: Array<Record<string, unknown>> = [
      { role: "user", parts: [{ text: renderTaskPrompt(task) }] },
    ];
    const functionDeclarations = TOOL_SCHEMAS.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));

    let turns = 0;
    for (; turns < maxTurns; turns++) {
      emit("info", `Google Gemini turn ${turns + 1}/${maxTurns} (${agent.model})`);
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          tools: [{ functionDeclarations }],
        }),
      });
      if (!res.ok) {
        throw new Error(`Gemini API error ${res.status}: ${await res.text()}`);
      }
      const data = (await res.json()) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              text?: string;
              functionCall?: { name: string; args?: Record<string, unknown> };
            }>;
          };
        }>;
      };
      const parts = data.candidates?.[0]?.content?.parts ?? [];
      contents.push({ role: "model", parts });
      const calls = parts.filter((p) => p.functionCall);
      if (calls.length === 0) break;

      const responseParts = calls.map((p) => ({
        functionResponse: {
          name: p.functionCall!.name,
          response: {
            output: executeWorkspaceTool(
              workspaceDir,
              p.functionCall!.name,
              p.functionCall!.args ?? {},
              sessionEnv,
            ),
          },
        },
      }));
      contents.push({ role: "user", parts: responseParts });
    }
    return { turns, durationMs: Date.now() - start, notes: ["google"] };
  }

  throw new Error(`Unsupported agent provider: ${agent.provider}`);
}
