import { useEffect, useMemo, useState } from "react";
import type {
  FailureClassification,
  FrameworkMigrationSpec,
  MigrationFrameworkResult,
  MigrationRunSummary,
  MigrationStageName,
} from "@flare-bench/core";
import { api, type MigrationFrameworkLogsResponse } from "../api.ts";
import { cleanTerminalOutput } from "../utils/terminal.ts";

interface MigrationFrameworkDetailProps {
  spec: FrameworkMigrationSpec;
  result?: MigrationFrameworkResult;
  run: MigrationRunSummary | null;
  onBack: () => void;
  onSelectSibling?: (delta: -1 | 1) => void;
}

type DetailTab = "terminal" | "container" | "stages" | "audit" | "artifacts";

const FAILURE_CLASS_DESCRIPTIONS: Record<FailureClassification, string> = {
  none: "All executed stages and transfer audit checks passed cleanly.",
  generator_error:
    "Upstream framework CLI scaffold or dependency installation failed before cf CLI ran.",
  framework_unsupported:
    "cf CLI reported that this framework is not yet supported by autoconfig in the tested version.",
  detection_failed:
    "cf init . could not detect the project framework or entry configuration automatically.",
  install_failed:
    "Installing Cloudflare adapter or Vite plugin dependencies via npm/pnpm failed.",
  config_incomplete:
    "Migration ran, but required transfer checks (cloudflare.config.ts, module type, scripts, or adapter) failed or left unresolved TODOs.",
  build_failed:
    "cf build failed before emitting a valid Build Output Specification v1 directory.",
  build_output_invalid:
    "cf build exited cleanly or partially, but .cloudflare/output/v1/config.json is missing or invalid.",
  dry_run_failed:
    "cf deploy --prebuilt --dry-run failed offline manifest/binding validation.",
  startup_check_failed:
    "cf workers check --prebuilt reported a Worker startup error or exceeded isolate startup limits.",
  runtime_smoke_failed:
    "cf dev failed to boot or returned non-200 / missing content markers during HTTP smoke checks.",
  timeout:
    "The container or stage command exceeded the timeout budget or crashed prior to completion.",
};

function stageCommandLabel(
  stage: MigrationStageName,
  spec: FrameworkMigrationSpec,
): string {
  switch (stage) {
    case "generate":
      return spec.installCommand
        ? `${spec.generatorCommand} && ${spec.installCommand}`
        : spec.generatorCommand;
    case "migrate":
      return spec.migrationMode === "wrangler-migrate"
        ? "cf migrate --force"
        : "cf init .";
    case "audit":
      return "flare-bench static transfer completeness audit";
    case "build":
      return "cf build";
    case "deploy_dry_run":
      return "cf deploy --prebuilt --dry-run";
    case "workers_check":
      return "cf workers check --prebuilt --outfile .flare-bench-startup.cpuprofile";
    case "smoke_test":
      return `cf dev + HTTP GET ${spec.smokePaths.join(", ")}`;
  }
}

export function MigrationFrameworkDetail({
  spec,
  result,
  run,
  onBack,
  onSelectSibling,
}: MigrationFrameworkDetailProps) {
  const [tab, setTab] = useState<DetailTab>("terminal");
  const [rawAnsi, setRawAnsi] = useState(false);
  const [copied, setCopied] = useState(false);
  const [stageFilter, setStageFilter] = useState<MigrationStageName | "all">("all");
  const [expandedStages, setExpandedStages] = useState<Record<string, boolean>>({});
  const [logsResp, setLogsResp] = useState<MigrationFrameworkLogsResponse | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [selectedAttempt, setSelectedAttempt] = useState<number>(1);
  const [artifactKey, setArtifactKey] = useState<string | null>(null);
  const [artifactBody, setArtifactBody] = useState<string | null>(null);
  const [artifactError, setArtifactError] = useState<string | null>(null);

  useEffect(() => {
    setStageFilter("all");
    setExpandedStages(() => {
      const initial: Record<string, boolean> = {};
      for (const st of result?.stages ?? []) {
        if (st.status === "fail") initial[st.stage] = true;
      }
      return initial;
    });
    setArtifactKey(null);
    setArtifactBody(null);
    setArtifactError(null);
    setSelectedAttempt(result?.attempts ?? 1);
  }, [spec.id, result?.id, result?.attempts, result?.stages]);

  useEffect(() => {
    if (!run?.id || !result) {
      setLogsResp(null);
      return;
    }
    let active = true;
    setLogsLoading(true);
    setLogsError(null);
    api
      .getMigrationFrameworkLogs(run.id, spec.id)
      .then((res) => {
        if (!active) return;
        setLogsResp(res);
        if (res.attempts.length > 0) {
          setSelectedAttempt(res.attempts[res.attempts.length - 1].attempt);
        }
      })
      .catch((err) => {
        if (!active) return;
        setLogsError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLogsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [run?.id, spec.id, result]);

  const formatOutput = (raw?: string): string => {
    if (!raw) return "";
    return rawAnsi ? raw : cleanTerminalOutput(raw);
  };

  const unifiedTerminalText = useMemo(() => {
    if (!result) return "";
    const stages =
      stageFilter === "all"
        ? result.stages
        : result.stages.filter((s) => s.stage === stageFilter);

    return stages
      .map((st) => {
        const header = `=== [${st.stage.toUpperCase()}] ${st.status.toUpperCase()} (${st.durationMs}ms${st.exitCode !== undefined ? `, exit=${st.exitCode}` : ""}) ===\n$ ${stageCommandLabel(st.stage, spec)}\n> ${st.summary}`;
        const out = formatOutput(st.stdoutSnippet);
        const err = formatOutput(st.stderrSnippet);
        const blocks = [header];
        if (out) blocks.push(`--- stdout ---\n${out}`);
        if (err) blocks.push(`--- stderr ---\n${err}`);
        return blocks.join("\n\n");
      })
      .join("\n\n");
  }, [result, stageFilter, rawAnsi, spec]);

  const failedStageObj = result?.stages.find((s) => s.status === "fail") ?? null;
  const failedDiag = failedStageObj
    ? cleanTerminalOutput(failedStageObj.stderrSnippet || failedStageObj.stdoutSnippet)
    : "";

  const loadArtifact = async (key: string) => {
    setArtifactKey(key);
    setArtifactError(null);
    try {
      const txt = await api.getArtifact(key);
      setArtifactBody(txt);
    } catch (err) {
      setArtifactBody(null);
      setArtifactError(err instanceof Error ? err.message : String(err));
    }
  };

  const copyTerminal = async () => {
    try {
      await navigator.clipboard.writeText(unifiedTerminalText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const currentAttemptLog =
    logsResp?.attempts.find((a) => a.attempt === selectedAttempt) ??
    logsResp?.attempts[0];

  return (
    <>
      <div className="card">
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 10,
            marginBottom: 14,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn btn-sm" onClick={onBack}>
              ← Back to Matrix
            </button>
            <span className="chip">{spec.category}</span>
            <span className="chip">{spec.migrationMode}</span>
            <span className="chip mono">{spec.generatorPackage}</span>
            {spec.audienceTier && (
              <span className="chip mono">
                {spec.audienceTier}
                {spec.audienceScore !== undefined ? ` · ${spec.audienceScore.toFixed(1)}` : ""}
              </span>
            )}
            {spec.cfRegistryStatus && (
              <span className="chip mono">cf:{spec.cfRegistryStatus}</span>
            )}
          </div>

          {onSelectSibling && (
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onSelectSibling(-1)}
              >
                ← Prev Framework
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onSelectSibling(1)}
              >
                Next Framework →
              </button>
            </div>
          )}
        </div>

        <div className="card-header" style={{ marginBottom: 10 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 20 }}>
              {spec.name}{" "}
              <span className="card-sub mono" style={{ fontSize: 13 }}>
                ({spec.id})
              </span>
            </h2>
            <div className="card-sub mono" style={{ marginTop: 4 }}>
              Generator command: <code style={{ color: "var(--accent)" }}>{spec.generatorCommand}</code>
              {spec.installCommand ? ` && ${spec.installCommand}` : ""}
            </div>
            {spec.notes && (
              <div className="card-sub" style={{ marginTop: 4 }}>
                Note: {spec.notes}
              </div>
            )}
          </div>

          {result ? (
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span className={`pill ${result.status}`} style={{ fontSize: 12, padding: "4px 10px" }}>
                {result.status}
              </span>
              <span className="chip mono">cf v{result.cfVersion}</span>
              <span className="chip mono">
                {result.attempts ?? 1} attempt{(result.attempts ?? 1) === 1 ? "" : "s"}
                {result.flakyRecovered ? " · recovered" : ""}
              </span>
            </div>
          ) : (
            <span className="pill skip">not run in selected sweep</span>
          )}
        </div>

        {result && result.status !== "pass" && (
          <div className={`detail-banner ${result.status}`} style={{ marginBottom: 14 }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 8,
                marginBottom: 6,
              }}
            >
              <strong>
                Diagnosis: Failed at stage{" "}
                <code className="mono">{result.failedStage ?? "audit"}</code> ·{" "}
                <code className="mono">{result.failureClass}</code>
              </strong>
              {result.attempts && result.attempts > 1 && (
                <span className="card-sub mono">
                  Retried across {result.attempts} isolated Container DO runs (attempt 1:{" "}
                  {result.firstAttemptStatus ?? result.status})
                </span>
              )}
            </div>
            <div className="card-sub" style={{ marginBottom: failedDiag ? 8 : 0 }}>
              {FAILURE_CLASS_DESCRIPTIONS[result.failureClass]}
            </div>
            {failedDiag && (
              <pre className="terminal" style={{ maxHeight: 280 }}>
                {failedDiag}
              </pre>
            )}
          </div>
        )}

        {result && (
          <div className="grid-4">
            <div style={{ background: "var(--bg-surface)", padding: 11, borderRadius: 8 }}>
              <div className="kpi-label">Generator / Framework Ver</div>
              <div className="mono" style={{ fontSize: 13, fontWeight: 700, marginTop: 4 }}>
                {result.frameworkVersion ?? "—"}
              </div>
              <div className="card-sub mono">
                CLI: {result.generatorVersion ?? "—"}
              </div>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 11, borderRadius: 8 }}>
              <div className="kpi-label">Bundle &amp; Assets</div>
              <div className="mono" style={{ fontSize: 15, fontWeight: 700, marginTop: 4 }}>
                {result.bundleGzipBytes > 0
                  ? `${(result.bundleGzipBytes / 1024).toFixed(1)} KB gzip`
                  : "Assets / N/A"}
              </div>
              <div className="card-sub mono">
                Raw {(result.bundleRawBytes / 1024).toFixed(1)} KB · Assets{" "}
                {(result.assetBytes / 1024).toFixed(1)} KB
              </div>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 11, borderRadius: 8 }}>
              <div className="kpi-label">Startup / Smoke TTFB</div>
              <div className="mono" style={{ fontSize: 15, fontWeight: 700, marginTop: 4 }}>
                {result.startupMs > 0 ? `${result.startupMs}ms` : "—"} /{" "}
                {result.smokeTtfbMs > 0 ? `${result.smokeTtfbMs}ms` : "—"}
              </div>
              <div className="card-sub mono">
                Total duration {(result.durationMs / 1000).toFixed(1)}s
              </div>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 11, borderRadius: 8 }}>
              <div className="kpi-label">Git Diff Footprint</div>
              <div className="mono" style={{ fontSize: 15, fontWeight: 700, marginTop: 4 }}>
                {result.gitDiffSummary.totalFilesChanged} files changed
              </div>
              <div className="card-sub mono">
                +{result.gitDiffSummary.added.length} / ~{result.gitDiffSummary.modified.length} / -
                {result.gitDiffSummary.deleted.length}
              </div>
            </div>
          </div>
        )}
      </div>

      {result && (
        <div className="card">
          <div className="subtab-bar">
            <button
              type="button"
              className={`subtab-btn ${tab === "terminal" ? "active" : ""}`}
              onClick={() => setTab("terminal")}
            >
              Stage Terminal Output
            </button>
            <button
              type="button"
              className={`subtab-btn ${tab === "container" ? "active" : ""}`}
              onClick={() => setTab("container")}
            >
              Container DO Logs (
              {logsResp?.attempts.reduce((s, a) => s + a.logs.length, 0) ?? "…"})
            </button>
            <button
              type="button"
              className={`subtab-btn ${tab === "stages" ? "active" : ""}`}
              onClick={() => setTab("stages")}
            >
              7-Stage Breakdown ({result.stages.length})
            </button>
            <button
              type="button"
              className={`subtab-btn ${tab === "audit" ? "active" : ""}`}
              onClick={() => setTab("audit")}
            >
              Transfer Audit &amp; Git Diff ({result.transferAudit.requiredPassed}/
              {result.transferAudit.requiredTotal})
            </button>
            <button
              type="button"
              className={`subtab-btn ${tab === "artifacts" ? "active" : ""}`}
              onClick={() => setTab("artifacts")}
            >
              R2 JSON Artifacts
            </button>
          </div>

          {tab === "terminal" && (
            <>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 8,
                  marginBottom: 10,
                }}
              >
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  <button
                    type="button"
                    className={`btn btn-sm ${stageFilter === "all" ? "btn-primary" : ""}`}
                    onClick={() => setStageFilter("all")}
                  >
                    All Stages
                  </button>
                  {result.stages.map((st) => (
                    <button
                      key={st.stage}
                      type="button"
                      className={`btn btn-sm ${stageFilter === st.stage ? "btn-primary" : ""}`}
                      onClick={() => setStageFilter(st.stage)}
                    >
                      {st.stage} ({st.status})
                    </button>
                  ))}
                </div>

                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setRawAnsi((v) => !v)}
                  >
                    {rawAnsi ? "Show Cleaned Output" : "Show Raw ANSI"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={copyTerminal}
                  >
                    {copied ? "Copied!" : "Copy Terminal Output"}
                  </button>
                </div>
              </div>

              <pre className="terminal" style={{ maxHeight: 540 }}>
                {unifiedTerminalText || "No terminal output was recorded for this run."}
              </pre>
            </>
          )}

          {tab === "container" && (
            <>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 8,
                  marginBottom: 10,
                }}
              >
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {(logsResp?.attempts ?? []).map((att) => (
                    <button
                      key={att.attempt}
                      type="button"
                      className={`btn btn-sm ${selectedAttempt === att.attempt ? "btn-primary" : ""}`}
                      onClick={() => setSelectedAttempt(att.attempt)}
                    >
                      Attempt #{att.attempt} ({att.logs.length} events)
                    </button>
                  ))}
                </div>
                {currentAttemptLog && (
                  <span className="card-sub mono">
                    Durable Object: {currentAttemptLog.doName}
                  </span>
                )}
              </div>

              {logsLoading ? (
                <div className="empty-box">
                  Querying Durable Object SQLite logs for {spec.id}...
                </div>
              ) : logsError ? (
                <div className="pill fail">Error loading DO logs: {logsError}</div>
              ) : currentAttemptLog && currentAttemptLog.logs.length > 0 ? (
                <pre className="terminal" style={{ maxHeight: 500 }}>
                  {currentAttemptLog.logs
                    .map(
                      (ev) =>
                        `#${ev.seq ?? "?"} ${ev.timestamp} [${ev.level.toUpperCase()}] [${ev.stage}] ${cleanTerminalOutput(ev.message)}`,
                    )
                    .join("\n")}
                </pre>
              ) : (
                <div className="empty-box">
                  No Container DO stream events stored for this attempt (locally ingested runs record full stdout/stderr in Stage Terminal Output and R2 JSON Artifacts).
                </div>
              )}
            </>
          )}

          {tab === "stages" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {result.stages.map((st) => {
                const isOpen = Boolean(expandedStages[st.stage]);
                const cleanedOut = formatOutput(st.stdoutSnippet);
                const cleanedErr = formatOutput(st.stderrSnippet);
                return (
                  <div key={st.stage} className="stage-accordion">
                    <button
                      type="button"
                      className="stage-accordion-head"
                      onClick={() =>
                        setExpandedStages((prev) => ({
                          ...prev,
                          [st.stage]: !prev[st.stage],
                        }))
                      }
                    >
                      <div>
                        <strong className="mono">{st.stage}</strong>
                        <span className="card-sub" style={{ marginLeft: 10 }}>
                          {st.summary}
                        </span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        {st.exitCode !== undefined && (
                          <span className="chip mono">exit {st.exitCode}</span>
                        )}
                        <span className="card-sub mono">{st.durationMs}ms</span>
                        <span className={`pill ${st.status}`}>{st.status}</span>
                        <span className="card-sub mono">{isOpen ? "▼" : "▶"}</span>
                      </div>
                    </button>

                    {isOpen && (
                      <div className="stage-accordion-body">
                        <div className="card-sub mono" style={{ margin: "10px 0 8px" }}>
                          Command: <code>{stageCommandLabel(st.stage, spec)}</code>
                        </div>
                        {cleanedOut && (
                          <>
                            <div className="field-label">stdout</div>
                            <pre className="terminal" style={{ marginBottom: 10, maxHeight: 260 }}>
                              {cleanedOut}
                            </pre>
                          </>
                        )}
                        {cleanedErr && (
                          <>
                            <div className="field-label">stderr</div>
                            <pre className="terminal" style={{ maxHeight: 260 }}>
                              {cleanedErr}
                            </pre>
                          </>
                        )}
                        {!cleanedOut && !cleanedErr && (
                          <div className="card-sub">
                            No stdout/stderr captured for this stage.
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {tab === "audit" && (
            <div className="grid-2">
              <div>
                <h4 style={{ margin: "0 0 10px" }}>
                  Transfer Completeness Audit ({result.transferAudit.requiredPassed}/
                  {result.transferAudit.requiredTotal} required ·{" "}
                  {result.transferAudit.recommendedPassed}/
                  {result.transferAudit.recommendedTotal} recommended)
                </h4>
                <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
                  {result.transferAudit.checks.map((chk) => (
                    <div
                      key={chk.id}
                      style={{
                        background: "var(--bg-surface)",
                        borderRadius: 7,
                        padding: "8px 10px",
                        border: "1px solid var(--border)",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                        <span style={{ fontSize: 12, fontWeight: 600 }}>{chk.label}</span>
                        <span
                          className={`pill ${chk.passed ? "pass" : chk.severity === "required" ? "fail" : "partial"}`}
                        >
                          {chk.passed ? "OK" : chk.severity}
                        </span>
                      </div>
                      <div className="card-sub mono" style={{ marginTop: 3 }}>
                        {chk.detail}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <h4 style={{ margin: "0 0 10px" }}>
                  Git Diff Footprint ({result.gitDiffSummary.totalFilesChanged} files)
                </h4>
                <pre className="terminal" style={{ maxHeight: 260 }}>
                  {[
                    ...result.gitDiffSummary.added.map((f) => `+ ${f}`),
                    ...result.gitDiffSummary.modified.map((f) => `~ ${f}`),
                    ...result.gitDiffSummary.deleted.map((f) => `- ${f}`),
                  ].join("\n") || "(no file changes recorded before stage stopped)"}
                </pre>

                {result.transferAudit.todoItems.length > 0 && (
                  <>
                    <h4 style={{ margin: "14px 0 8px" }}>Unresolved TODOs</h4>
                    <pre className="terminal" style={{ maxHeight: 160 }}>
                      {result.transferAudit.todoItems.join("\n")}
                    </pre>
                  </>
                )}

                {result.transferAudit.conflictingAdapters.length > 0 && (
                  <>
                    <h4 style={{ margin: "14px 0 8px" }}>Conflicting Adapters</h4>
                    <pre className="terminal" style={{ maxHeight: 120 }}>
                      {result.transferAudit.conflictingAdapters.join("\n")}
                    </pre>
                  </>
                )}
              </div>
            </div>
          )}

          {tab === "artifacts" && (
            <>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
                {result.artifactKey && (
                  <button
                    type="button"
                    className={`btn btn-sm ${artifactKey === result.artifactKey ? "btn-primary" : ""}`}
                    onClick={() => loadArtifact(result.artifactKey!)}
                  >
                    Canonical R2 Result ({result.artifactKey})
                  </button>
                )}
                {(logsResp?.attempts ?? [])
                  .filter((a) => a.artifactKey)
                  .map((a) => (
                    <button
                      key={a.attempt}
                      type="button"
                      className={`btn btn-sm ${artifactKey === a.artifactKey ? "btn-primary" : ""}`}
                      onClick={() => loadArtifact(a.artifactKey!)}
                    >
                      Attempt #{a.attempt} Raw Snapshot
                    </button>
                  ))}
              </div>

              {artifactError && <div className="pill fail">{artifactError}</div>}
              {artifactBody ? (
                <pre className="terminal" style={{ maxHeight: 500 }}>
                  {artifactBody}
                </pre>
              ) : (
                <div className="empty-box">
                  Click one of the R2 artifact buttons above to fetch the stored JSON snapshot.
                </div>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}
