import { useEffect, useState } from "react";
import type {
  FrameworkMigrationSpec,
  MigrationFrameworkResult,
  MigrationRunSummary,
  MigrationStageName,
} from "@flare-bench/core";
import { api } from "../api.ts";

interface MigrationMatrixProps {
  frameworks: FrameworkMigrationSpec[];
  runs: MigrationRunSummary[];
  latestRun: MigrationRunSummary | null;
}

const STAGES: Array<{ key: MigrationStageName; label: string }> = [
  { key: "generate", label: "Gen" },
  { key: "migrate", label: "Mig" },
  { key: "audit", label: "Aud" },
  { key: "build", label: "Bld" },
  { key: "deploy_dry_run", label: "Dry" },
  { key: "workers_check", label: "Chk" },
  { key: "smoke_test", label: "Smk" },
];

export function MigrationMatrix({
  frameworks,
  runs,
  latestRun,
}: MigrationMatrixProps) {
  const [selectedRunId, setSelectedRunId] = useState<string>(
    latestRun?.id ?? runs[0]?.id ?? "",
  );
  const [runDetail, setRunDetail] = useState<MigrationRunSummary | null>(
    latestRun,
  );
  const [inspected, setInspected] =
    useState<MigrationFrameworkResult | null>(null);
  const [artifactJson, setArtifactJson] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedRunId && (latestRun?.id || runs[0]?.id)) {
      setSelectedRunId(latestRun?.id ?? runs[0]?.id ?? "");
    }
  }, [latestRun, runs, selectedRunId]);

  useEffect(() => {
    if (!selectedRunId) return;
    let active = true;
    api
      .getMigrationRun(selectedRunId)
      .then(({ run }) => {
        if (!active) return;
        setRunDetail(run);
        setInspected(run.results?.[0] ?? null);
        setArtifactJson(null);
      })
      .catch(() => {
        if (active) setRunDetail(latestRun);
      });
    return () => {
      active = false;
    };
  }, [selectedRunId, latestRun]);

  const loadArtifact = async (key: string) => {
    try {
      const txt = await api.getArtifact(key);
      setArtifactJson(txt);
    } catch (err) {
      setArtifactJson(
        `Error loading artifact ${key}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const resultsById = new Map(
    (runDetail?.results ?? []).map((r) => [r.frameworkId, r]),
  );

  return (
    <>
      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title">
              Direction 2 · Framework Generator & `cf` Migration Matrix
            </h3>
            <div className="card-sub">
              Isolated container runs testing upstream framework generators →{" "}
              <code className="mono">cf init .</code> /{" "}
              <code className="mono">cf migrate --force</code> → transfer audit →{" "}
              <code className="mono">cf deploy --dry-run</code> → live{" "}
              <code className="mono">cf dev</code> smoke
            </div>
          </div>
          {runs.length > 0 && (
            <select
              value={selectedRunId}
              onChange={(e) => setSelectedRunId(e.target.value)}
              style={{ width: 290 }}
            >
              {runs.map((r) => (
                <option key={r.id} value={r.id}>
                  cf {r.cfVersion} · {r.passed}/{r.totalFrameworks} pass · {r.id}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Framework</th>
                <th>Mode</th>
                <th>Gen / FW Ver</th>
                {STAGES.map((st) => (
                  <th key={st.key} style={{ textAlign: "center" }}>
                    {st.label}
                  </th>
                ))}
                <th>Status</th>
                <th>Attempts</th>
                <th>Bundle</th>
                <th>Smoke TTFB</th>
                <th>Failure Class</th>
              </tr>
            </thead>
            <tbody>
              {frameworks.map((fw) => {
                const res = resultsById.get(fw.id);
                const stageMap = new Map(
                  (res?.stages ?? []).map((s) => [s.stage, s]),
                );
                return (
                  <tr
                    key={fw.id}
                    className={res ? "clickable" : ""}
                    onClick={() => {
                      if (res) {
                        setInspected(res);
                        setArtifactJson(null);
                      }
                    }}
                  >
                    <td>
                      <strong>{fw.name}</strong>
                      <div className="card-sub mono">{fw.generatorPackage}</div>
                    </td>
                    <td>
                      <span className="chip">{fw.migrationMode}</span>
                    </td>
                    <td className="mono" style={{ fontSize: 11 }}>
                      {res?.frameworkVersion ?? res?.generatorVersion ?? "—"}
                    </td>
                    {STAGES.map((st) => {
                      const s = stageMap.get(st.key);
                      if (!s) {
                        return (
                          <td key={st.key} style={{ textAlign: "center" }}>
                            <span className="card-sub">—</span>
                          </td>
                        );
                      }
                      return (
                        <td key={st.key} style={{ textAlign: "center" }}>
                          <span className={`pill ${s.status}`}>{s.status}</span>
                        </td>
                      );
                    })}
                    <td>
                      {res ? (
                        <span className={`pill ${res.status}`}>{res.status}</span>
                      ) : (
                        <span className="card-sub">not run</span>
                      )}
                    </td>
                    <td className="mono" style={{ fontSize: 11 }}>
                      {res ? (
                        res.flakyRecovered ? (
                          <span className="pill partial">
                            {res.attempts ?? 2} · recovered
                          </span>
                        ) : (res.attempts ?? 1) > 1 ? (
                          <span>{res.attempts} · retried</span>
                        ) : (
                          <span>{res.attempts ?? 1}</span>
                        )
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="mono">
                      {res && res.bundleGzipBytes > 0
                        ? `${(res.bundleGzipBytes / 1024).toFixed(1)} KB`
                        : "—"}
                    </td>
                    <td className="mono">
                      {res && res.smokeTtfbMs > 0
                        ? `${res.smokeTtfbMs.toFixed(0)} ms`
                        : "—"}
                    </td>
                    <td className="mono" style={{ fontSize: 11 }}>
                      {res ? res.failureClass : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {inspected && (
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">
                Transfer Audit & Stage Inspector · {inspected.frameworkName}
              </h3>
              <div className="card-sub mono">
                cf v{inspected.cfVersion} · duration {(inspected.durationMs / 1000).toFixed(1)}s ·{" "}
                {inspected.gitDiffSummary.totalFilesChanged} files changed · attempts {inspected.attempts ?? 1}
                {inspected.flakyRecovered
                  ? ` (recovered from ${inspected.firstAttemptStatus ?? "fail"}: ${inspected.firstAttemptFailureClass ?? "unknown"})`
                  : inspected.retried && inspected.firstAttemptStatus
                    ? ` (first attempt: ${inspected.firstAttemptStatus})`
                    : ""}
              </div>
            </div>
            {inspected.artifactKey && (
              <button
                className="btn btn-sm"
                onClick={() => loadArtifact(inspected.artifactKey!)}
              >
                Load R2 Full Artifact
              </button>
            )}
          </div>

          <div className="grid-2">
            <div>
              <h4 style={{ margin: "0 0 10px" }}>7-Stage Execution Log</h4>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {inspected.stages.map((st) => (
                  <div
                    key={st.stage}
                    style={{
                      background: "var(--bg-surface)",
                      borderRadius: 7,
                      padding: 10,
                      border: "1px solid var(--border)",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                      }}
                    >
                      <strong className="mono">{st.stage}</strong>
                      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <span className="card-sub mono">{st.durationMs}ms</span>
                        <span className={`pill ${st.status}`}>{st.status}</span>
                      </div>
                    </div>
                    <div className="card-sub" style={{ marginTop: 4 }}>
                      {st.summary}
                    </div>
                    {(st.stderrSnippet || st.stdoutSnippet) && st.status === "fail" && (
                      <pre className="terminal" style={{ marginTop: 8, maxHeight: 140 }}>
                        {st.stderrSnippet || st.stdoutSnippet}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div>
              <h4 style={{ margin: "0 0 10px" }}>
                Transfer Completeness Audit ({inspected.transferAudit.requiredPassed}/
                {inspected.transferAudit.requiredTotal} required)
              </h4>
              <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
                {inspected.transferAudit.checks.map((chk) => (
                  <div
                    key={chk.id}
                    style={{
                      background: "var(--bg-surface)",
                      borderRadius: 7,
                      padding: "8px 10px",
                      border: "1px solid var(--border)",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <span style={{ fontSize: 12, fontWeight: 600 }}>
                        {chk.label}
                      </span>
                      <span className={`pill ${chk.passed ? "pass" : chk.severity === "required" ? "fail" : "partial"}`}>
                        {chk.passed ? "OK" : chk.severity}
                      </span>
                    </div>
                    <div className="card-sub mono" style={{ marginTop: 3 }}>
                      {chk.detail}
                    </div>
                  </div>
                ))}
              </div>

              <h4 style={{ margin: "16px 0 8px" }}>Git Diff Footprint</h4>
              <div className="terminal" style={{ maxHeight: 140 }}>
                {inspected.gitDiffSummary.added.map((f) => `+ ${f}`).join("\n")}
                {inspected.gitDiffSummary.modified.length > 0 ? "\n" : ""}
                {inspected.gitDiffSummary.modified.map((f) => `~ ${f}`).join("\n")}
                {inspected.gitDiffSummary.totalFilesChanged === 0
                  ? "(no diff recorded)"
                  : ""}
              </div>
            </div>
          </div>

          {artifactJson && (
            <div style={{ marginTop: 16 }}>
              <h4 style={{ margin: "0 0 8px" }}>R2 Stored Artifact</h4>
              <pre className="terminal">{artifactJson}</pre>
            </div>
          )}
        </div>
      )}
    </>
  );
}
