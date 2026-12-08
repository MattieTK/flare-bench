import { useEffect, useMemo, useRef, useState } from "react";
import type {
  EvalRunSummary,
  EvalTaskResult,
  EvalTaskSpec,
  LeaderboardRow,
} from "@flare-bench/core";
import { scoreToGrade } from "@flare-bench/core";
import { api } from "../api.ts";
import { PERFORMANCE_METHODOLOGY } from "../data/eval-guides.ts";
import {
  useScrollToElement,
  type RouterControls,
} from "../hooks/useRouter.ts";
import {
  buildAppUrl,
  parseEvalsHash,
  type AppRoute,
} from "../utils/router.ts";
import { EvalTaskDetail } from "./EvalTaskDetail.tsx";
import { InfoTooltip } from "./InfoTooltip.tsx";
import { InlineCodeText } from "./InlineCodeText.tsx";
import { SectionHashAnchor, ShareLinkButton } from "./ShareButton.tsx";

interface AgentLeaderboardProps {
  leaderboard: LeaderboardRow[];
  tasks: EvalTaskSpec[];
  runs: EvalRunSummary[];
  route: AppRoute;
  loading: boolean;
  externalHashSeq: number;
  navigate: RouterControls["navigate"];
  setHash: RouterControls["setHash"];
  linkProps: RouterControls["linkProps"];
}

type SortKey =
  | "compositeScore"
  | "correctnessAvg"
  | "speedAvg"
  | "resourceAvg"
  | "avgCostPer1M"
  | "avgP99Ms";

const VALID_SORT_KEYS = new Set<string>([
  "compositeScore",
  "correctnessAvg",
  "speedAvg",
  "resourceAvg",
  "avgCostPer1M",
  "avgP99Ms",
]);

function parseSortKey(raw?: string): SortKey {
  return raw && VALID_SORT_KEYS.has(raw) ? (raw as SortKey) : "compositeScore";
}

export function AgentLeaderboard({
  leaderboard,
  tasks,
  runs,
  route,
  loading,
  externalHashSeq,
  navigate,
  setHash,
  linkProps,
}: AgentLeaderboardProps) {
  const urlRunId =
    route.page === "evals" || route.page === "eval-task"
      ? route.runId
      : undefined;
  const selectedRunId = urlRunId || runs[0]?.id || "";
  const sortBy: SortKey =
    route.page === "evals" ? parseSortKey(route.sort) : "compositeScore";
  const inspectedTaskId = route.page === "eval-task" ? route.taskId : null;

  const parsedHash = useMemo(() => parseEvalsHash(route.hash), [route.hash]);
  const [runDetail, setRunDetail] = useState<EvalRunSummary | null>(null);
  const [selectedTaskResult, setSelectedTaskResult] =
    useState<EvalTaskResult | null>(null);
  const [showMethodology, setShowMethodology] = useState<boolean>(true);

  const hashRef = useRef(route.hash);
  hashRef.current = route.hash;

  useEffect(() => {
    if (!externalHashSeq) return;
    const next = parseEvalsHash(route.hash);
    if (next.expandMethodology) {
      setShowMethodology(true);
    }
    if (next.telemetryTaskId && runDetail?.results) {
      const match = runDetail.results.find(
        (r) => r.taskId === next.telemetryTaskId,
      );
      if (match) setSelectedTaskResult(match);
    }
  }, [externalHashSeq, route.hash, runDetail]);

  useEffect(() => {
    if (!selectedRunId) return;
    let active = true;
    api
      .getEvalRun(selectedRunId)
      .then(({ run }) => {
        if (!active) return;
        setRunDetail(run);
        const h = parseEvalsHash(hashRef.current);
        const preferred = h.telemetryTaskId
          ? run.results?.find((r) => r.taskId === h.telemetryTaskId)
          : undefined;
        setSelectedTaskResult(preferred ?? run.results?.[0] ?? null);
      })
      .catch(() => {
        if (active) setRunDetail(null);
      });
    return () => {
      active = false;
    };
  }, [selectedRunId]);

  useScrollToElement(
    route.page === "evals" ? parsedHash.sectionId : null,
    route.page === "evals" && externalHashSeq > 0 ? externalHashSeq : 0,
  );

  const sorted = [...leaderboard].sort((a, b) => {
    if (sortBy === "avgCostPer1M" || sortBy === "avgP99Ms") {
      return a[sortBy] - b[sortBy];
    }
    return b[sortBy] - a[sortBy];
  });

  if (inspectedTaskId) {
    const inspectedTask = tasks.find((t) => t.id === inspectedTaskId) ?? null;
    const backRoute: AppRoute = {
      page: "evals",
      ...(urlRunId ? { runId: urlRunId } : {}),
      hash: "",
    };

    if (!inspectedTask) {
      if (loading && tasks.length === 0) {
        return (
          <div className="card">
            <div className="empty-box">Loading task specification…</div>
          </div>
        );
      }
      return (
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">Eval Task Not Found</h3>
              <div className="card-sub mono">
                Unknown task ID: {inspectedTaskId}
              </div>
            </div>
            <a className="btn btn-sm" {...linkProps(backRoute)}>
              ← Back to Agent Benchmarks
            </a>
          </div>
        </div>
      );
    }

    const taskResultForDetail =
      runDetail?.results?.find((r) => r.taskId === inspectedTask.id) ??
      undefined;

    return (
      <EvalTaskDetail
        task={inspectedTask}
        allTasks={tasks}
        latestResult={taskResultForDetail}
        modelName={runDetail?.model}
        routeHash={route.hash}
        externalHashSeq={externalHashSeq}
        onSetHash={setHash}
        backLinkProps={linkProps(backRoute)}
        taskLinkProps={(targetId) =>
          linkProps({
            page: "eval-task",
            taskId: targetId,
            ...(urlRunId ? { runId: urlRunId } : {}),
            hash: "",
          })
        }
      />
    );
  }

  const shareUrl = buildAppUrl({
    page: "evals",
    ...(selectedRunId ? { runId: selectedRunId } : {}),
    ...(sortBy !== "compositeScore" ? { sort: sortBy } : {}),
    hash: route.hash,
  });

  const taskRoute = (taskId: string): AppRoute => ({
    page: "eval-task",
    taskId,
    ...(selectedRunId ? { runId: selectedRunId } : {}),
    hash: "",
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
              Evaluated on multi-primitive Cloudflare builds — click any task
              suite card below to inspect architecture diagrams, grader tests
              &amp; pricing calculations.
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <span className="card-sub">Sort:</span>
            <select
              value={sortBy}
              onChange={(e) => {
                const nextSort = parseSortKey(e.target.value);
                navigate(
                  {
                    page: "evals",
                    ...(urlRunId ? { runId: urlRunId } : {}),
                    ...(nextSort !== "compositeScore" ? { sort: nextSort } : {}),
                    hash: route.hash,
                  },
                  { replace: true },
                );
              }}
              style={{ width: "auto" }}
            >
              <option value="compositeScore">Frontier Score</option>
              <option value="correctnessAvg">Correctness</option>
              <option value="speedAvg">Speed &amp; RPS</option>
              <option value="resourceAvg">Resource Score</option>
              <option value="avgCostPer1M">Lowest $/1M Ops</option>
              <option value="avgP99Ms">Lowest p99</option>
            </select>
            <ShareLinkButton url={shareUrl} label="Share View" />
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
                  <th>
                    <InfoTooltip
                      label="Frontier"
                      title="Composite Frontier Score (0–100)"
                      description="Weighted average of Correctness (45%), Speed (25%), Resource & Cost Efficiency (20%), and Architecture (10%). Gated when correctness < 50%."
                    />
                  </th>
                  <th>
                    <InfoTooltip
                      label="Correctness"
                      title="Correctness & Concurrency (45%)"
                      description="Weighted pass rate of functional, concurrency (80-way race / 50x singleflight / CRDT LWW), and fault-tolerance checks minus HTTP error penalties."
                    />
                  </th>
                  <th>
                    <InfoTooltip
                      label="Speed"
                      title="Speed & Throughput (25%)"
                      description="40% p99 latency + 15% p50 latency + 30% RPS + 15% startup CPU ms measured against live workerd (`cf dev`), attenuated if correctness < 50%."
                    />
                  </th>
                  <th>
                    <InfoTooltip
                      label="Resource"
                      title="Resource & Cost Efficiency (20%)"
                      description="Compares estimated $/1M ops, bundle gzip bytes, D1 rows read/written per op, and DO SQLite DB bytes via node:sqlite inspection against task SLAs."
                    />
                  </th>
                  <th>
                    <InfoTooltip
                      label="Arch"
                      title="Architecture & Deployability (10%)"
                      description="Validates cloudflare.config.ts bindings/exports, cf build Output v1, cf deploy --dry-run, cf workers check, and idiomatic Cloudflare primitives."
                    />
                  </th>
                  <th>Avg p99</th>
                  <th>Avg RPS</th>
                  <th>
                    <InfoTooltip
                      label="$/1M Ops"
                      title="Normalized Cost per 1M Operations"
                      description="Scales measured Worker requests, CPU-ms, D1/DO SQLite rows, KV, R2, Queues, and Workflow steps using official Workers Paid pricing."
                    />
                  </th>
                </tr>
              </thead>
              <tbody>
                {sorted.map((row) => (
                  <tr
                    key={`${row.provider}:${row.model}`}
                    className="clickable"
                    onClick={() =>
                      navigate(
                        {
                          page: "evals",
                          runId: row.latestRunId,
                          ...(sortBy !== "compositeScore" ? { sort: sortBy } : {}),
                          hash: route.hash,
                        },
                        { replace: true },
                      )
                    }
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

      <div className="card" id="methodology">
        <div
          className="card-header"
          style={{ marginBottom: showMethodology ? 14 : 0 }}
        >
          <div>
            <h3 className="card-title">
              How We Record Performance &amp; Compute the Frontier Score
              <SectionHashAnchor
                hash="methodology"
                title="Copy direct link to scoring methodology"
                onActivate={() => setShowMethodology(true)}
                onSetHash={setHash}
              />
            </h3>
            <div className="card-sub">
              Real <code className="mono">workerd</code> execution + OS CPU
              sampling + Miniflare v3 SQLite inspection + Cloudflare Paid pricing
              normalization
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              const next = !showMethodology;
              setShowMethodology(next);
              if (next) {
                setHash("methodology", { replace: true });
              } else if (route.hash === "methodology") {
                setHash("", { replace: true });
              }
            }}
          >
            {showMethodology ? "Hide Methodology" : "Show Methodology"}
          </button>
        </div>

        {showMethodology && (
          <>
            <div className="method-grid" style={{ marginBottom: 14 }}>
              {PERFORMANCE_METHODOLOGY.pipelineSteps.map((st) => (
                <div
                  key={st.step}
                  style={{
                    background: "var(--bg-surface)",
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    padding: 11,
                  }}
                >
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 700,
                      color: "var(--accent)",
                      marginBottom: 4,
                    }}
                  >
                    <InlineCodeText text={st.step} />
                  </div>
                  <div
                    className="card-sub"
                    style={{ fontSize: 11.5, lineHeight: 1.45 }}
                  >
                    <InlineCodeText text={st.detail} />
                  </div>
                </div>
              ))}
            </div>

            <div className="grid-2">
              <div
                style={{
                  background: "var(--bg-surface)",
                  padding: 12,
                  borderRadius: 8,
                }}
              >
                <h4 style={{ margin: "0 0 8px", fontSize: 13 }}>
                  Frontier Score Formula (4 Weighted Pillars)
                </h4>
                <div
                  style={{ display: "flex", flexDirection: "column", gap: 7 }}
                >
                  {PERFORMANCE_METHODOLOGY.pillars.map((p) => (
                    <div
                      key={p.name}
                      style={{
                        borderBottom: "1px solid var(--border)",
                        paddingBottom: 6,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          fontSize: 12,
                        }}
                      >
                        <strong>{p.name}</strong>
                        <span className="pill orange">{p.weight}</span>
                      </div>
                      <div
                        className="card-sub mono"
                        style={{ marginTop: 2 }}
                      >
                        {p.formula}
                      </div>
                      <div className="card-sub" style={{ marginTop: 2 }}>
                        <InlineCodeText text={p.notes} />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div
                style={{
                  background: "var(--bg-surface)",
                  padding: 12,
                  borderRadius: 8,
                }}
              >
                <h4 style={{ margin: "0 0 8px", fontSize: 13 }}>
                  Normalized Pricing Coefficients ($ / 1M Ops)
                </h4>
                <div
                  style={{ display: "flex", flexDirection: "column", gap: 5 }}
                >
                  {PERFORMANCE_METHODOLOGY.pricingRates.map((r) => (
                    <div
                      key={r.resource}
                      className="mono"
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        fontSize: 11.5,
                        borderBottom: "1px solid var(--border)",
                        paddingBottom: 4,
                      }}
                    >
                      <span className="card-sub">{r.resource}</span>
                      <span>{r.rate}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </>
        )}
      </div>

      <div className="grid-3">
        {tasks.map((t) => {
          const targetRoute = taskRoute(t.id);
          const tLink = linkProps(targetRoute);
          return (
            <div
              key={t.id}
              role="button"
              tabIndex={0}
              className="card task-card-interactive"
              onClick={() => navigate(targetRoute)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  navigate(targetRoute);
                }
              }}
            >
              <div>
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
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: 5,
                    marginBottom: 10,
                  }}
                >
                  {t.primitives.map((p) => (
                    <span key={p} className="chip">
                      {p}
                    </span>
                  ))}
                </div>
              </div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 8,
                  paddingTop: 8,
                  borderTop: "1px solid var(--border)",
                }}
              >
                <div className="card-sub mono">
                  SLA: &le;{t.sla.targetP99Ms}ms · &ge;{t.sla.targetRps} RPS ·
                  &le;${t.sla.targetCostPer1MUsd}/1M
                </div>
                <a
                  href={tLink.href}
                  onClick={(e) => {
                    e.stopPropagation();
                    tLink.onClick(e);
                  }}
                  className="mono"
                  style={{
                    fontSize: 11,
                    color: "var(--accent)",
                    whiteSpace: "nowrap",
                    textDecoration: "none",
                  }}
                >
                  Architecture &amp; Tests →
                </a>
              </div>
            </div>
          );
        })}
      </div>

      {runs.length > 0 && (
        <div className="card" id="telemetry">
          <div className="card-header">
            <div>
              <h3 className="card-title">
                Run &amp; Task Telemetry Drilldown
                <SectionHashAnchor
                  hash={
                    selectedTaskResult
                      ? `telemetry/${selectedTaskResult.taskId}`
                      : "telemetry"
                  }
                  title="Copy direct link to telemetry drilldown"
                  onSetHash={setHash}
                />
              </h3>
              <div className="card-sub">
                Select any run and task to inspect latency histograms, resource
                budgets, and check outcomes
              </div>
            </div>
            <select
              value={selectedRunId}
              onChange={(e) => {
                navigate(
                  {
                    page: "evals",
                    runId: e.target.value || undefined,
                    ...(sortBy !== "compositeScore" ? { sort: sortBy } : {}),
                    hash: route.hash,
                  },
                  { replace: true },
                );
              }}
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
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 8,
                  marginBottom: 16,
                }}
              >
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {runDetail.results.map((res) => (
                    <button
                      key={res.id}
                      type="button"
                      className={`btn btn-sm ${selectedTaskResult?.id === res.id ? "btn-primary" : ""}`}
                      onClick={() => {
                        setSelectedTaskResult(res);
                        setHash(`telemetry/${res.taskId}`, { replace: true });
                      }}
                    >
                      {res.taskId} ({res.score.total.toFixed(1)})
                    </button>
                  ))}
                </div>
                {selectedTaskResult && (
                  <a
                    className="btn btn-sm"
                    {...linkProps(taskRoute(selectedTaskResult.taskId))}
                  >
                    View {selectedTaskResult.taskId} Architecture &amp; Grader →
                  </a>
                )}
              </div>

              {selectedTaskResult && (
                <div className="grid-2">
                  <div>
                    <h4 style={{ margin: "0 0 10px" }}>
                      4-Pillar Score &amp; Latency
                    </h4>
                    {[
                      [
                        "Correctness (45%)",
                        selectedTaskResult.score.correctness,
                      ],
                      ["Speed & RPS (25%)", selectedTaskResult.score.speed],
                      [
                        "Resource Efficiency (20%)",
                        selectedTaskResult.score.resourceEfficiency,
                      ],
                      [
                        "Architecture (10%)",
                        selectedTaskResult.score.architecture,
                      ],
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
                          <span className="mono">
                            {Number(val).toFixed(1)}
                          </span>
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
                      <div
                        style={{
                          background: "var(--bg-surface)",
                          padding: 10,
                          borderRadius: 6,
                        }}
                      >
                        <div className="card-sub">p50 / p95 / p99</div>
                        <strong>
                          {selectedTaskResult.latency.p50Ms} /{" "}
                          {selectedTaskResult.latency.p95Ms} /{" "}
                          {selectedTaskResult.latency.p99Ms} ms
                        </strong>
                      </div>
                      <div
                        style={{
                          background: "var(--bg-surface)",
                          padding: 10,
                          borderRadius: 6,
                        }}
                      >
                        <div className="card-sub">Throughput</div>
                        <strong>{selectedTaskResult.latency.rps} RPS</strong>
                      </div>
                      <div
                        style={{
                          background: "var(--bg-surface)",
                          padding: 10,
                          borderRadius: 6,
                        }}
                      >
                        <div className="card-sub">Est. Cost / 1M</div>
                        <strong>
                          $
                          {selectedTaskResult.resources.estimatedCostPer1MOpsUsd.toFixed(
                            4,
                          )}
                        </strong>
                      </div>
                    </div>

                    <div
                      className="grid-3 mono"
                      style={{ marginTop: 10, fontSize: 12 }}
                    >
                      <div
                        style={{
                          background: "var(--bg-surface)",
                          padding: 10,
                          borderRadius: 6,
                        }}
                      >
                        <div className="card-sub">Bundle (Gzip)</div>
                        <strong>
                          {(
                            selectedTaskResult.resources.bundleGzipBytes / 1024
                          ).toFixed(1)}{" "}
                          KB
                        </strong>
                      </div>
                      <div
                        style={{
                          background: "var(--bg-surface)",
                          padding: 10,
                          borderRadius: 6,
                        }}
                      >
                        <div className="card-sub">Startup / CPU</div>
                        <strong>
                          {selectedTaskResult.resources.startupCpuMs}ms /{" "}
                          {selectedTaskResult.resources.cpuMsPerReq}ms
                        </strong>
                      </div>
                      <div
                        style={{
                          background: "var(--bg-surface)",
                          padding: 10,
                          borderRadius: 6,
                        }}
                      >
                        <div className="card-sub">D1 + DO SQLite</div>
                        <strong>
                          {Math.round(
                            selectedTaskResult.resources.d1DbBytes / 1024,
                          )}
                          KB +{" "}
                          {Math.round(
                            selectedTaskResult.resources.doSqliteDbBytes / 1024,
                          )}
                          KB
                        </strong>
                      </div>
                    </div>
                  </div>

                  <div>
                    <h4 style={{ margin: "0 0 10px" }}>
                      Verification Checks (
                      {
                        selectedTaskResult.checks.filter((c) => c.passed)
                          .length
                      }
                      /{selectedTaskResult.checks.length})
                    </h4>
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                      }}
                    >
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
                            <span
                              className={`pill ${chk.passed ? "pass" : "fail"}`}
                            >
                              {chk.passed ? "PASS" : "FAIL"}
                            </span>
                          </div>
                          {chk.detail && (
                            <div
                              className="card-sub mono"
                              style={{ marginTop: 4 }}
                            >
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
