import { useEffect, useState } from "react";
import type {
  EvalRunSummary,
  EvalTaskResult,
  EvalTaskSpec,
  LeaderboardRow,
} from "@flare-bench/core";
import { scoreToGrade } from "@flare-bench/core";
import { api } from "../api.ts";

interface AgentLeaderboardProps {
  leaderboard: LeaderboardRow[];
  tasks: EvalTaskSpec[];
  runs: EvalRunSummary[];
}

type SortKey =
  | "compositeScore"
  | "correctnessAvg"
  | "speedAvg"
  | "resourceAvg"
  | "avgCostPer1M"
  | "avgP99Ms";

export function AgentLeaderboard({
  leaderboard,
  tasks,
  runs,
}: AgentLeaderboardProps) {
  const [sortBy, setSortBy] = useState<SortKey>("compositeScore");
  const [selectedRunId, setSelectedRunId] = useState<string>(
    runs[0]?.id ?? "",
  );
  const [runDetail, setRunDetail] = useState<EvalRunSummary | null>(null);
  const [selectedTaskResult, setSelectedTaskResult] =
    useState<EvalTaskResult | null>(null);

  useEffect(() => {
    if (!selectedRunId && runs[0]?.id) {
      setSelectedRunId(runs[0].id);
    }
  }, [runs, selectedRunId]);

  useEffect(() => {
    if (!selectedRunId) return;
    let active = true;
    api
      .getEvalRun(selectedRunId)
      .then(({ run }) => {
        if (!active) return;
        setRunDetail(run);
        setSelectedTaskResult(run.results?.[0] ?? null);
      })
      .catch(() => {
        if (active) setRunDetail(null);
      });
    return () => {
      active = false;
    };
  }, [selectedRunId]);

  const sorted = [...leaderboard].sort((a, b) => {
    if (sortBy === "avgCostPer1M" || sortBy === "avgP99Ms") {
      return a[sortBy] - b[sortBy];
    }
    return b[sortBy] - a[sortBy];
  });

  return (
    <>
      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title">
              Direction 1 · Agent Frontier Leaderboard
            </h3>
            <div className="card-sub">
              Evaluated on multi-primitive Cloudflare builds — scored by correctness (45%), speed (25%), resource efficiency (20%), architecture (10%)
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <span className="card-sub">Sort:</span>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortKey)}
              style={{ width: "auto" }}
            >
              <option value="compositeScore">Frontier Score</option>
              <option value="correctnessAvg">Correctness</option>
              <option value="speedAvg">Speed & RPS</option>
              <option value="resourceAvg">Resource Score</option>
              <option value="avgCostPer1M">Lowest $/1M Ops</option>
              <option value="avgP99Ms">Lowest p99</option>
            </select>
          </div>
        </div>

        {sorted.length === 0 ? (
          <div className="empty-box">
            No completed agent eval runs yet. Start with{" "}
            <code className="mono">pnpm bench:eval verify-reference</code>.
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Provider</th>
                  <th>Frontier</th>
                  <th>Correctness</th>
                  <th>Speed</th>
                  <th>Resource</th>
                  <th>Arch</th>
                  <th>Avg p99</th>
                  <th>Avg RPS</th>
                  <th>$/1M Ops</th>
                </tr>
              </thead>
              <tbody>
                {sorted.map((row) => (
                  <tr
                    key={`${row.provider}:${row.model}`}
                    className="clickable"
                    onClick={() => setSelectedRunId(row.latestRunId)}
                  >
                    <td>
                      <strong>{row.model}</strong>
                      <div className="card-sub">
                        {row.tasksPassed}/{row.tasksAttempted} passed
                      </div>
                    </td>
                    <td>
                      <span className="chip">{row.provider}</span>
                    </td>
                    <td className="mono">
                      <span
                        className={`grade-badge grade-${scoreToGrade(row.compositeScore)}`}
                        style={{ marginRight: 8 }}
                      >
                        {scoreToGrade(row.compositeScore)}
                      </span>
                      <strong>{row.compositeScore.toFixed(1)}</strong>
                    </td>
                    <td className="mono">{row.correctnessAvg.toFixed(1)}</td>
                    <td className="mono">{row.speedAvg.toFixed(1)}</td>
                    <td className="mono">{row.resourceAvg.toFixed(1)}</td>
                    <td className="mono">{row.architectureAvg.toFixed(1)}</td>
                    <td className="mono">{row.avgP99Ms.toFixed(1)} ms</td>
                    <td className="mono">{row.avgRps.toFixed(1)}</td>
                    <td className="mono">${row.avgCostPer1M.toFixed(4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="grid-3">
        {tasks.map((t) => (
          <div key={t.id} className="card">
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 8,
              }}
            >
              <strong style={{ fontSize: 14 }}>{t.name}</strong>
              <span className="pill orange">{t.difficulty}</span>
            </div>
            <p className="card-sub" style={{ margin: "8px 0 10px" }}>
              {t.tagline}
            </p>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginBottom: 10 }}>
              {t.primitives.map((p) => (
                <span key={p} className="chip">
                  {p}
                </span>
              ))}
            </div>
            <div className="card-sub mono">
              SLA: p99 ≤ {t.sla.targetP99Ms}ms · ≥{t.sla.targetRps} RPS · ≤$
              {t.sla.targetCostPer1MUsd}/1M
            </div>
          </div>
        ))}
      </div>

      {runs.length > 0 && (
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">Run & Task Telemetry Drilldown</h3>
              <div className="card-sub">
                Select any run and task to inspect latency histograms, resource budgets, and check outcomes
              </div>
            </div>
            <select
              value={selectedRunId}
              onChange={(e) => setSelectedRunId(e.target.value)}
              style={{ width: 300 }}
            >
              {runs.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.model} · {r.compositeScore.toFixed(1)} · {r.id}
                </option>
              ))}
            </select>
          </div>

          {runDetail?.results && runDetail.results.length > 0 ? (
            <>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }}>
                {runDetail.results.map((res) => (
                  <button
                    key={res.id}
                    className={`btn btn-sm ${selectedTaskResult?.id === res.id ? "btn-primary" : ""}`}
                    onClick={() => setSelectedTaskResult(res)}
                  >
                    {res.taskId} ({res.score.total.toFixed(1)})
                  </button>
                ))}
              </div>

              {selectedTaskResult && (
                <div className="grid-2">
                  <div>
                    <h4 style={{ margin: "0 0 10px" }}>4-Pillar Score & Latency</h4>
                    {[
                      ["Correctness (45%)", selectedTaskResult.score.correctness],
                      ["Speed & RPS (25%)", selectedTaskResult.score.speed],
                      [
                        "Resource Efficiency (20%)",
                        selectedTaskResult.score.resourceEfficiency,
                      ],
                      ["Architecture (10%)", selectedTaskResult.score.architecture],
                    ].map(([label, val]) => (
                      <div key={String(label)} style={{ marginBottom: 10 }}>
                        <div
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            fontSize: 12,
                            marginBottom: 4,
                          }}
                        >
                          <span>{label}</span>
                          <span className="mono">{Number(val).toFixed(1)}</span>
                        </div>
                        <div className="bar-track">
                          <div
                            className="bar-fill"
                            style={{ width: `${Math.min(100, Number(val))}%` }}
                          />
                        </div>
                      </div>
                    ))}

                    <div
                      className="grid-3 mono"
                      style={{ marginTop: 14, fontSize: 12 }}
                    >
                      <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 6 }}>
                        <div className="card-sub">p50 / p95 / p99</div>
                        <strong>
                          {selectedTaskResult.latency.p50Ms} /{" "}
                          {selectedTaskResult.latency.p95Ms} /{" "}
                          {selectedTaskResult.latency.p99Ms} ms
                        </strong>
                      </div>
                      <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 6 }}>
                        <div className="card-sub">Throughput</div>
                        <strong>{selectedTaskResult.latency.rps} RPS</strong>
                      </div>
                      <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 6 }}>
                        <div className="card-sub">Est. Cost / 1M</div>
                        <strong>
                          ${selectedTaskResult.resources.estimatedCostPer1MOpsUsd.toFixed(4)}
                        </strong>
                      </div>
                    </div>

                    <div
                      className="grid-3 mono"
                      style={{ marginTop: 10, fontSize: 12 }}
                    >
                      <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 6 }}>
                        <div className="card-sub">Bundle (Gzip)</div>
                        <strong>
                          {(selectedTaskResult.resources.bundleGzipBytes / 1024).toFixed(1)} KB
                        </strong>
                      </div>
                      <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 6 }}>
                        <div className="card-sub">Startup / CPU</div>
                        <strong>
                          {selectedTaskResult.resources.startupCpuMs}ms /{" "}
                          {selectedTaskResult.resources.cpuMsPerReq}ms
                        </strong>
                      </div>
                      <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 6 }}>
                        <div className="card-sub">D1 + DO SQLite</div>
                        <strong>
                          {Math.round(selectedTaskResult.resources.d1DbBytes / 1024)}KB +{" "}
                          {Math.round(selectedTaskResult.resources.doSqliteDbBytes / 1024)}KB
                        </strong>
                      </div>
                    </div>
                  </div>

                  <div>
                    <h4 style={{ margin: "0 0 10px" }}>
                      Verification Checks ({selectedTaskResult.checks.filter((c) => c.passed).length}/
                      {selectedTaskResult.checks.length})
                    </h4>
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      {selectedTaskResult.checks.map((chk) => (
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
                              alignItems: "center",
                              gap: 8,
                            }}
                          >
                            <span style={{ fontSize: 12, fontWeight: 600 }}>
                              {chk.name}
                            </span>
                            <span className={`pill ${chk.passed ? "pass" : "fail"}`}>
                              {chk.passed ? "PASS" : "FAIL"}
                            </span>
                          </div>
                          {chk.detail && (
                            <div className="card-sub mono" style={{ marginTop: 4 }}>
                              {chk.detail}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="empty-box">No task results stored for this run.</div>
          )}
        </div>
      )}
    </>
  );
}
