import { DurableObject } from "cloudflare:workers";
import type {
  AgentConfig,
  EvalTaskResult,
  LiveRunEvent,
  MigrationRunSummary,
} from "@flare-bench/core";
import type { Env } from "./env.ts";

const INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000;
const RESULT_MARKER = "__FLARE_BENCH_RESULT__:";
const EVENT_PREFIX = "EVENT:";

export class BenchmarkRunnerDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS run_logs (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_run_logs_run ON run_logs(run_id, seq);
      `);
      if (this.ctx.container?.running) {
        await this.ctx.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
      }
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const runId = url.searchParams.get("runId") ?? "default";

      this.ctx.acceptWebSocket(server, [runId]);
      server.serializeAttachment({ runId });

      const history = await this.getLogs(0);
      for (const ev of history) {
        try {
          server.send(JSON.stringify(ev));
        } catch {
          break;
        }
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname.endsWith("/logs")) {
      const afterSeq = Number(url.searchParams.get("afterSeq") ?? "0");
      const logs = await this.getLogs(Number.isFinite(afterSeq) ? afterSeq : 0);
      return Response.json({ logs });
    }

    return Response.json({
      ok: true,
      containerAttached: Boolean(this.ctx.container),
      containerRunning: Boolean(this.ctx.container?.running),
    });
  }

  async webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): Promise<void> {
    // Keepalive / future interactive control channel
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  async appendEvent(event: LiveRunEvent): Promise<void> {
    const rowJson = JSON.stringify(event);
    this.ctx.storage.sql.exec(
      `INSERT INTO run_logs (run_id, payload, created_at) VALUES (?, ?, ?)`,
      event.runId,
      rowJson,
      event.timestamp,
    );
    const seqRow = this.ctx.storage.sql
      .exec<{ seq: number }>(`SELECT last_insert_rowid() as seq`)
      .one();
    const enriched: LiveRunEvent = { ...event, seq: seqRow.seq };
    const msg = JSON.stringify(enriched);

    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
      } catch {
        // ignore closed sockets
      }
    }
  }

  async getLogs(afterSeq = 0): Promise<LiveRunEvent[]> {
    const rows = this.ctx.storage.sql
      .exec<{ seq: number; payload: string }>(
        `SELECT seq, payload FROM run_logs WHERE seq > ? ORDER BY seq ASC LIMIT 500`,
        afterSeq,
      )
      .toArray();
    const out: LiveRunEvent[] = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.payload) as LiveRunEvent;
        out.push({ ...parsed, seq: r.seq });
      } catch {
        // skip malformed log
      }
    }
    return out;
  }

  private async ensureContainerStarted(
    extraEnv: Record<string, string> = {},
  ): Promise<Container> {
    const container = this.ctx.container;
    if (!container) {
      throw new Error(
        "Container binding is unavailable in this runtime mode (deploy or run with Docker container binding enabled).",
      );
    }

    if (!container.running) {
      const image = container.images.runner;
      if (!image) {
        throw new Error("Container image 'runner' is not registered on BenchmarkRunnerDO.");
      }
      container.start({
        image,
        entrypoint: ["sleep", "infinity"],
        enableInternet: true,
        instance: "standard-2",
        env: {
          CI: "true",
          NO_COLOR: "1",
          FORCE_COLOR: "0",
          ...extraEnv,
        },
      });
    }

    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    return container;
  }

  private async execContainerJson<T>(
    runId: string,
    kind: "eval" | "migration",
    targetId: string,
    cmd: string[],
    execEnv: Record<string, string>,
  ): Promise<T> {
    const container = await this.ensureContainerStarted(execEnv);
    await this.appendEvent({
      runId,
      kind,
      timestamp: new Date().toISOString(),
      level: "info",
      stage: "container",
      targetId,
      message: `Executing inside Cloudflare Container: ${cmd.join(" ")}`,
    });

    const proc = await container.exec(cmd, {
      cwd: "/opt/flare-bench",
      env: {
        CI: "true",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        ...execEnv,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    let resultJson: string | null = null;
    const stderrChunks: string[] = [];

    const readStdout = (async () => {
      if (!proc.stdout) return;
      const decoder = new TextDecoder();
      let buffer = "";
      const reader = proc.stdout.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            await this.handleContainerLine(runId, kind, targetId, line, (res) => {
              resultJson = res;
            });
          }
        }
        if (buffer.trim()) {
          await this.handleContainerLine(runId, kind, targetId, buffer, (res) => {
            resultJson = res;
          });
        }
      } finally {
        reader.releaseLock();
      }
    })();

    const readStderr = (async () => {
      if (!proc.stderr) return;
      const decoder = new TextDecoder();
      const reader = proc.stderr.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const text = decoder.decode(value, { stream: true });
          if (text.trim()) {
            stderrChunks.push(text);
          }
        }
      } finally {
        reader.releaseLock();
      }
    })();

    const [exitCode] = await Promise.all([proc.exitCode, readStdout, readStderr]);
    if (exitCode !== 0 && !resultJson) {
      const errText = stderrChunks.join("").slice(-2000);
      await this.appendEvent({
        runId,
        kind,
        timestamp: new Date().toISOString(),
        level: "error",
        stage: "container",
        targetId,
        message: `Container exited with code ${exitCode}: ${errText}`,
      });
      throw new Error(`Container process failed (${exitCode}): ${errText}`);
    }

    if (!resultJson) {
      throw new Error("Container process completed without emitting __FLARE_BENCH_RESULT__.");
    }

    return JSON.parse(resultJson) as T;
  }

  private async handleContainerLine(
    runId: string,
    kind: "eval" | "migration",
    targetId: string,
    line: string,
    onResult: (json: string) => void,
  ): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.startsWith(RESULT_MARKER)) {
      onResult(trimmed.slice(RESULT_MARKER.length));
      return;
    }
    if (trimmed.startsWith(EVENT_PREFIX)) {
      try {
        const ev = JSON.parse(trimmed.slice(EVENT_PREFIX.length)) as LiveRunEvent;
        await this.appendEvent(ev);
        return;
      } catch {
        // fall through to raw log
      }
    }
    await this.appendEvent({
      runId,
      kind,
      timestamp: new Date().toISOString(),
      level: "info",
      stage: "container",
      targetId,
      message: trimmed.slice(0, 1000),
    });
  }

  async runMigrationJob(params: {
    runId: string;
    frameworkIds: string[];
    refreshCfLatest?: boolean;
    targetCfVersion?: string;
    retries?: number;
  }): Promise<MigrationRunSummary> {
    const cmd = [
      "tsx",
      "/opt/flare-bench/scripts/run-migration.mjs",
      "--run-id",
      params.runId,
      "--frameworks",
      params.frameworkIds.join(","),
    ];
    if (params.refreshCfLatest) {
      cmd.push("--refresh-cf");
    }
    if (params.targetCfVersion) {
      cmd.push("--cf-version", params.targetCfVersion);
    }
    if (params.retries !== undefined) {
      cmd.push("--retries", String(Math.max(0, Math.floor(params.retries))));
    }
    return this.execContainerJson<MigrationRunSummary>(
      params.runId,
      "migration",
      params.frameworkIds.join(","),
      cmd,
      {},
    );
  }

  async runEvalJob(params: {
    runId: string;
    taskId: string;
    agent: AgentConfig;
    retries?: number;
  }): Promise<EvalTaskResult> {
    const cmd = [
      "tsx",
      "/opt/flare-bench/scripts/run-eval.mjs",
      "--run-id",
      params.runId,
      "--task",
      params.taskId,
      "--provider",
      params.agent.provider,
      "--model",
      params.agent.model,
    ];
    if (params.agent.cliCommand) {
      cmd.push("--cli-command", params.agent.cliCommand);
    }
    if (params.retries !== undefined) {
      cmd.push("--retries", String(Math.max(0, Math.floor(params.retries))));
    }

    const secrets: Record<string, string> = {};
    if (this.env.ANTHROPIC_API_KEY) secrets.ANTHROPIC_API_KEY = this.env.ANTHROPIC_API_KEY;
    if (this.env.OPENAI_API_KEY) secrets.OPENAI_API_KEY = this.env.OPENAI_API_KEY;
    if (this.env.GOOGLE_API_KEY) secrets.GOOGLE_API_KEY = this.env.GOOGLE_API_KEY;
    if (this.env.OPENROUTER_API_KEY) secrets.OPENROUTER_API_KEY = this.env.OPENROUTER_API_KEY;

    const summary = await this.execContainerJson<{ results?: EvalTaskResult[] }>(
      params.runId,
      "eval",
      params.taskId,
      cmd,
      secrets,
    );

    const first = summary.results?.[0];
    if (!first) {
      throw new Error(`No result returned for task ${params.taskId}`);
    }
    return first;
  }
}
