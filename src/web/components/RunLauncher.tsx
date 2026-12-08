import { useEffect, useState } from "react";
import type {
  AgentProvider,
  EvalTaskSpec,
  FrameworkMigrationSpec,
  LiveRunEvent,
} from "@flare-bench/core";
import { api, connectRunWebSocket } from "../api.ts";

interface RunLauncherProps {
  tasks: EvalTaskSpec[];
  frameworks: FrameworkMigrationSpec[];
  onRefresh: () => void;
}

export function RunLauncher({
  tasks,
  frameworks,
  onRefresh,
}: RunLauncherProps) {
  const [provider, setProvider] = useState<AgentProvider>("reference");
  const [model, setModel] = useState("cloudflare-reference-v1");
  const [selectedTasks, setSelectedTasks] = useState<string[]>(
    tasks.map((t) => t.id),
  );
  const [selectedFrameworks, setSelectedFrameworks] = useState<string[]>([
    "tanstack-start",
    "nextjs",
    "astro",
    "nuxt",
    "vue",
    "qwik",
    "wrangler-complex",
  ]);
  const [refreshCf, setRefreshCf] = useState(true);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [wsState, setWsState] = useState<string>("idle");
  const [logs, setLogs] = useState<LiveRunEvent[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!activeRunId) return;
    setLogs([]);
    const closeWs = connectRunWebSocket(
      activeRunId,
      (ev) => {
        setLogs((prev) => [...prev.slice(-300), ev]);
      },
      (st) => setWsState(st),
    );
    return () => closeWs();
  }, [activeRunId]);

  const toggleItem = (list: string[], id: string, setFn: (v: string[]) => void) => {
    setFn(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  };

  const launchEval = async () => {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await api.triggerEvalRun({
        provider,
        model,
        taskIds: selectedTasks,
      });
      setActiveRunId(res.runId);
      onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const launchMigration = async () => {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await api.triggerMigrationRun({
        frameworkIds: selectedFrameworks,
        triggeredBy: "dashboard",
        refreshCfLatest: refreshCf,
      });
      setActiveRunId(res.runId);
      onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      {errorMsg && (
        <div className="pill fail" style={{ padding: "8px 12px" }}>
          {errorMsg}
        </div>
      )}

      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">Launch Direction 1 · Agent Eval Workflow</h3>
              <div className="card-sub">
                Dispatches <code className="mono">EvalRunWorkflow</code> → Cloudflare Container DO
              </div>
            </div>
          </div>

          <div className="grid-2" style={{ marginBottom: 12 }}>
            <div>
              <label className="field-label">Provider</label>
              <select
                value={provider}
                onChange={(e) => setProvider(e.target.value as AgentProvider)}
              >
                <option value="reference">Reference Baseline (0 LLM cost)</option>
                <option value="anthropic">Anthropic (Messages API)</option>
                <option value="openai">OpenAI (Chat Completions)</option>
                <option value="google">Google (Gemini)</option>
                <option value="openrouter">OpenRouter</option>
                <option value="cli">External CLI Agent</option>
              </select>
            </div>
            <div>
              <label className="field-label">Model Identifier</label>
              <input
                className="input mono"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
            </div>
          </div>

          <label className="field-label">Frontier Suites ({selectedTasks.length})</label>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 14 }}>
            {tasks.map((t) => {
              const on = selectedTasks.includes(t.id);
              return (
                <button
                  key={t.id}
                  type="button"
                  className={`btn btn-sm ${on ? "btn-primary" : ""}`}
                  onClick={() => toggleItem(selectedTasks, t.id, setSelectedTasks)}
                >
                  {t.id}
                </button>
              );
            })}
          </div>

          <button
            className="btn btn-primary"
            disabled={submitting || selectedTasks.length === 0}
            onClick={launchEval}
          >
            Start EvalRunWorkflow
          </button>

          <div className="terminal" style={{ marginTop: 14 }}>
            {`# Run locally or inside Docker and upload to this Worker:\npnpm bench:eval verify-reference --task ${selectedTasks.join(",") || "all"} --upload ${window.location.origin}`}
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">
                Launch Direction 2 · cf Migration Matrix Workflow
              </h3>
              <div className="card-sub">
                Dispatches <code className="mono">MigrationMatrixWorkflow</code> across Containers
              </div>
            </div>
          </div>

          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 8,
              marginBottom: 8,
            }}
          >
            <label className="field-label" style={{ marginBottom: 0 }}>
              Target Generators ({selectedFrameworks.length}/{frameworks.length})
            </label>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setSelectedFrameworks(frameworks.map((f) => f.id))}
              >
                All
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  setSelectedFrameworks(
                    frameworks
                      .filter(
                        (f) =>
                          f.audienceTier === "T1" || f.audienceTier === "T2",
                      )
                      .map((f) => f.id),
                  )
                }
              >
                T1–T2
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  setSelectedFrameworks(
                    frameworks
                      .filter(
                        (f) =>
                          f.cfRegistryStatus !== undefined &&
                          f.cfRegistryStatus !== "unregistered",
                      )
                      .map((f) => f.id),
                  )
                }
              >
                cf Registry
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setSelectedFrameworks([])}
              >
                Clear
              </button>
            </div>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 }}>
            {frameworks.map((f) => {
              const on = selectedFrameworks.includes(f.id);
              return (
                <button
                  key={f.id}
                  type="button"
                  className={`btn btn-sm ${on ? "btn-primary" : ""}`}
                  onClick={() =>
                    toggleItem(selectedFrameworks, f.id, setSelectedFrameworks)
                  }
                >
                  {f.id}
                </button>
              );
            })}
          </div>

          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              fontSize: 13,
              marginBottom: 14,
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={refreshCf}
              onChange={(e) => setRefreshCf(e.target.checked)}
            />
            Install <code className="mono">cf@latest</code> inside container before running
          </label>

          <button
            className="btn btn-primary"
            disabled={submitting || selectedFrameworks.length === 0}
            onClick={launchMigration}
          >
            Start MigrationMatrixWorkflow
          </button>

          <div className="terminal" style={{ marginTop: 14 }}>
            {`# Run isolated Docker matrix locally & ingest into Worker:\npnpm bench:migrate run --frameworks ${selectedFrameworks.join(",") || "all"} --docker --upload ${window.location.origin}`}
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title">
              Live WebSocket Stream (`BenchmarkRunnerDO` Hibernation API)
            </h3>
            <div className="card-sub mono">
              Run: {activeRunId ?? "(none active)"} · socket: {wsState}
            </div>
          </div>
          {activeRunId && (
            <button
              className="btn btn-sm"
              onClick={async () => {
                const { logs: fetched } = await api.getRunLogs(activeRunId);
                setLogs(fetched);
              }}
            >
              Fetch DO SQLite Logs
            </button>
          )}
        </div>
        <div className="terminal">
          {logs.length === 0
            ? "Waiting for live stream events..."
            : logs
                .map(
                  (l) =>
                    `${l.timestamp.slice(11, 19)} [${l.level.toUpperCase()}] [${l.stage}/${l.targetId}] ${l.message}`,
                )
                .join("\n")}
        </div>
      </div>
    </>
  );
}
