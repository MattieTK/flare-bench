import { useState } from "react";
import type {
  CfReleaseRecord,
  EvalTaskSpec,
  FrameworkMigrationSpec,
  LeaderboardRow,
  MigrationHistoryResponse,
  MigrationRunSummary,
} from "@flare-bench/core";
import { scoreToGrade } from "@flare-bench/core";
import {
  api,
  type DynamicProbeResult,
  type HealthInfo,
  type ReleaseCheckResponse,
} from "../api.ts";
import {
  useScrollToElement,
  type RouterControls,
} from "../hooks/useRouter.ts";
import { MigrationTrendChart } from "./MigrationTrendChart.tsx";
import { SectionHashAnchor } from "./ShareButton.tsx";

interface OverviewProps {
  health: HealthInfo | null;
  leaderboard: LeaderboardRow[];
  tasks: EvalTaskSpec[];
  frameworks: FrameworkMigrationSpec[];
  latestMigration: MigrationRunSummary | null;
  migrationHistory: MigrationHistoryResponse | null;
  releases: CfReleaseRecord[];
  totalEvalRuns: number;
  routeHash: string;
  externalHashSeq: number;
  navigate: RouterControls["navigate"];
  onSetHash: (hash: string, opts?: { replace?: boolean }) => void;
  linkProps: RouterControls["linkProps"];
  onRefresh: () => Promise<void> | void;
}

export function Overview({
  health,
  leaderboard,
  tasks,
  frameworks,
  latestMigration,
  migrationHistory,
  releases,
  totalEvalRuns,
  routeHash,
  externalHashSeq,
  navigate,
  onSetHash,
  linkProps,
  onRefresh,
}: OverviewProps) {
  const scrollTarget =
    routeHash === "probe" ||
    routeHash === "releases" ||
    routeHash === "migration-trend"
      ? routeHash
      : null;
  useScrollToElement(scrollTarget, externalHashSeq);
  const [probe, setProbe] = useState<DynamicProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [checkingRelease, setCheckingRelease] = useState(false);
  const [releaseCheckRes, setReleaseCheckRes] =
    useState<ReleaseCheckResponse | null>(null);
  const [releaseError, setReleaseError] = useState<string | null>(null);

  const topModel = leaderboard[0];
  const lowestCost =
    leaderboard.length > 0
      ? [...leaderboard].sort((a, b) => a.avgCostPer1M - b.avgCostPer1M)[0]
      : null;

  const migPassRate =
    latestMigration && latestMigration.totalFrameworks > 0
      ? Math.round(
          (latestMigration.passed / latestMigration.totalFrameworks) * 100,
        )
      : null;

  const triggerProbe = async () => {
    setProbing(true);
    setProbeError(null);
    try {
      const res = await api.runDynamicProbe(20);
      setProbe(res);
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbing(false);
    }
  };

  const triggerReleaseCheck = async (force = false) => {
    setCheckingRelease(true);
    setReleaseError(null);
    try {
      const res = await api.checkRelease({ force, retryFailedCount: 1 });
      setReleaseCheckRes(res);
      await onRefresh();
    } catch (err) {
      setReleaseError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingRelease(false);
    }
  };

  // Build 7-stage funnel counts from latestMigration
  const stageNames = [
    "generate",
    "migrate",
    "audit",
    "build",
    "deploy_dry_run",
    "workers_check",
    "smoke_test",
  ] as const;

  const stageCounts = stageNames.map((st) => {
    const results = latestMigration?.results ?? [];
    const passed = results.filter((r) =>
      r.stages.some((s) => s.stage === st && s.status === "pass"),
    ).length;
    return { stage: st, passed, total: results.length };
  });

  return (
    <>
      <div className="grid-4">
        <div className="card">
          <div className="kpi-label">Top Frontier Score</div>
          <div className="kpi-val mono">
            {topModel ? (
              <>
                {topModel.compositeScore.toFixed(1)}{" "}
                <span
                  className={`grade-badge grade-${scoreToGrade(topModel.compositeScore)}`}
                >
                  {scoreToGrade(topModel.compositeScore)}
                </span>
              </>
            ) : (
              "—"
            )}
          </div>
          <div className="kpi-foot">
            {topModel
              ? `${topModel.model} (${topModel.tasksPassed}/${topModel.tasksAttempted} passed)`
              : "No eval runs ingested yet"}
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">Best Edge Cost / 1M Ops</div>
          <div className="kpi-val mono">
            {lowestCost ? `$${lowestCost.avgCostPer1M.toFixed(3)}` : "—"}
          </div>
          <div className="kpi-foot">
            {lowestCost
              ? `${lowestCost.model} · ${lowestCost.avgP99Ms.toFixed(1)}ms avg p99`
              : `${tasks.length} frontier multi-primitive suites ready`}
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">cf Migration Matrix</div>
          <div className="kpi-val mono">
            {latestMigration ? (
              <>
                {latestMigration.passed}/{latestMigration.totalFrameworks}{" "}
                <span style={{ fontSize: 16, color: "var(--emerald)" }}>
                  ({migPassRate}%)
                </span>
              </>
            ) : (
              `0/${frameworks.length}`
            )}
          </div>
          <div className="kpi-foot">
            {latestMigration
              ? `cf v${latestMigration.cfVersion} · ${latestMigration.partial} partial, ${latestMigration.failed} fail`
              : `${frameworks.length} framework & Wrangler generators tracked`}
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">Platform Telemetry Runs</div>
          <div className="kpi-val mono">{totalEvalRuns}</div>
          <div className="kpi-foot">
            Backed by Cloudflare D1 + R2 + KV + DO + Workflows
          </div>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">
                Direction 1 · Frontier Score vs Resource Cost
              </h3>
              <div className="card-sub">
                Correctness-gated score (0–100) vs normalized USD per 1M edge ops
              </div>
            </div>
            <a
              className="btn btn-sm"
              {...linkProps({ page: "evals", hash: "" })}
            >
              View Leaderboard →
            </a>
          </div>
          {leaderboard.length === 0 ? (
            <div className="empty-box">
              No model evaluations recorded yet. Run{" "}
              <code className="mono">pnpm bench:eval verify-reference</code> or
              trigger an eval workflow.
            </div>
          ) : (
            <svg viewBox="0 0 540 210" style={{ width: "100%", height: 210 }}>
              <line
                x1="44"
                y1="16"
                x2="44"
                y2="176"
                stroke="rgba(255,255,255,0.14)"
              />
              <line
                x1="44"
                y1="176"
                x2="520"
                y2="176"
                stroke="rgba(255,255,255,0.14)"
              />
              {[25, 50, 75, 100].map((v) => {
                const y = 176 - (v / 100) * 150;
                return (
                  <g key={v}>
                    <line
                      x1="44"
                      y1={y}
                      x2="520"
                      y2={y}
                      stroke="rgba(255,255,255,0.06)"
                      strokeDasharray="3 3"
                    />
                    <text
                      x="38"
                      y={y + 4}
                      textAnchor="end"
                      fill="#64748b"
                      fontSize="10"
                      fontFamily="monospace"
                    >
                      {v}
                    </text>
                  </g>
                );
              })}
              {leaderboard.slice(0, 8).map((row, idx) => {
                const barW = Math.min(44, 420 / Math.max(1, leaderboard.slice(0, 8).length) - 10);
                const x = 60 + idx * (barW + 14);
                const h = (row.compositeScore / 100) * 150;
                const y = 176 - h;
                return (
                  <g key={`${row.provider}:${row.model}`}>
                    <rect
                      x={x}
                      y={y}
                      width={barW}
                      height={Math.max(2, h)}
                      rx="4"
                      fill="#f38020"
                      opacity="0.9"
                    />
                    <text
                      x={x + barW / 2}
                      y={y - 5}
                      textAnchor="middle"
                      fill="#eef2f6"
                      fontSize="10"
                      fontFamily="monospace"
                    >
                      {row.compositeScore.toFixed(0)}
                    </text>
                    <text
                      x={x + barW / 2}
                      y="194"
                      textAnchor="middle"
                      fill="#94a3b8"
                      fontSize="10"
                    >
                      {row.model.slice(0, 9)}
                    </text>
                  </g>
                );
              })}
            </svg>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">
                Direction 2 · cf CLI 7-Stage Transfer Funnel
              </h3>
              <div className="card-sub">
                Framework generator pass counts from scaffold through cf deploy --dry-run & smoke
              </div>
            </div>
            <a
              className="btn btn-sm"
              {...linkProps({ page: "migrations", hash: "" })}
            >
              Open Matrix →
            </a>
          </div>
          {!latestMigration ? (
            <div className="empty-box">
              No migration sweep recorded yet. Run{" "}
              <code className="mono">pnpm bench:migrate run --docker</code> to
              populate the {frameworks.length}-framework matrix.
            </div>
          ) : (
            <svg viewBox="0 0 540 210" style={{ width: "100%", height: 210 }}>
              {stageCounts.map((item, idx) => {
                const y = 14 + idx * 27;
                const pct =
                  item.total > 0 ? Math.round((item.passed / item.total) * 100) : 0;
                const barMax = 300;
                const fillW = (pct / 100) * barMax;
                return (
                  <g key={item.stage}>
                    <text
                      x="118"
                      y={y + 14}
                      textAnchor="end"
                      fill="#94a3b8"
                      fontSize="11"
                      fontFamily="monospace"
                    >
                      {item.stage}
                    </text>
                    <rect
                      x="128"
                      y={y + 3}
                      width={barMax}
                      height="14"
                      rx="4"
                      fill="#161c2a"
                    />
                    <rect
                      x="128"
                      y={y + 3}
                      width={fillW}
                      height="14"
                      rx="4"
                      fill={pct === 100 ? "#10b981" : pct >= 60 ? "#f38020" : "#f43f5e"}
                    />
                    <text
                      x="438"
                      y={y + 14}
                      fill="#eef2f6"
                      fontSize="11"
                      fontFamily="monospace"
                    >
                      {item.passed}/{item.total} ({pct}%)
                    </text>
                  </g>
                );
              })}
            </svg>
          )}
        </div>
      </div>

      <MigrationTrendChart
        history={migrationHistory}
        selectedRunId={latestMigration?.id}
        onSelectRun={(runId) =>
          navigate({ page: "migrations", runId, hash: "diff" })
        }
        id="migration-trend"
        hash="migration-trend"
        onSetHash={onSetHash}
        compact
        headerAction={
          <a
            className="btn btn-sm"
            {...linkProps({ page: "migrations", hash: "trend" })}
          >
            Open Trend &amp; Diff →
          </a>
        }
      />

      <div className="card" id="probe">
        <div className="card-header">
          <div>
            <h3 className="card-title">
              Live Cloudflare Worker Loader Self-Probe (`env.LOADER`)
              <SectionHashAnchor
                hash="probe"
                title="Copy direct link to Dynamic Worker Probe"
                onSetHash={onSetHash}
              />
            </h3>
            <div className="card-sub">
              Spawns an untrusted isolated Dynamic Worker directly inside this Worker with{" "}
              <code className="mono">globalOutbound: null</code> and measures cold + warm p99
            </div>
          </div>
          <button
            className="btn btn-primary"
            onClick={triggerProbe}
            disabled={probing}
          >
            {probing ? "Probing Dynamic Isolate..." : "Run Dynamic Worker Probe"}
          </button>
        </div>
        {probeError && (
          <div className="pill fail" style={{ marginBottom: 10 }}>
            {probeError}
          </div>
        )}
        {probe ? (
          <div className="grid-4">
            <div style={{ background: "var(--bg-surface)", padding: 12, borderRadius: 8 }}>
              <div className="kpi-label">Isolate Load Time</div>
              <div className="mono" style={{ fontSize: 20, fontWeight: 700 }}>
                {probe.loadMs} ms
              </div>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 12, borderRadius: 8 }}>
              <div className="kpi-label">Cold Fetch / Warm p50</div>
              <div className="mono" style={{ fontSize: 20, fontWeight: 700 }}>
                {probe.coldMs} / {probe.p50Ms} ms
              </div>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 12, borderRadius: 8 }}>
              <div className="kpi-label">Warm p99 ({probe.iterations}x)</div>
              <div className="mono" style={{ fontSize: 20, fontWeight: 700 }}>
                {probe.p99Ms} ms
              </div>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 12, borderRadius: 8 }}>
              <div className="kpi-label">SSRF Egress Block</div>
              <div style={{ marginTop: 4 }}>
                <span className={`pill ${probe.egressBlocked ? "pass" : "fail"}`}>
                  {probe.egressBlocked ? "BLOCKED (SAFE)" : "EXPOSED"}
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="card-sub">
            Click <strong>Run Dynamic Worker Probe</strong> to execute a live{" "}
            <code className="mono">env.LOADER.load()</code> verification in{" "}
            <code className="mono">workerd</code>.
          </div>
        )}
      </div>

      <div className="card" id="releases">
        <div className="card-header">
          <div>
            <h3 className="card-title">
              cf Release Watcher &amp; Retry Policy
              <SectionHashAnchor
                hash="releases"
                title="Copy direct link to cf Release Watcher"
                onSetHash={onSetHash}
              />
            </h3>
            <div className="card-sub">
              Cron polls npm every 15m (<code className="mono">{health?.releaseWatchSchedule ?? "*/15 * * * *"}</code>),
              daily sweep (<code className="mono">{health?.dailySweepSchedule ?? "0 4 * * *"}</code>),
              webhook (<code className="mono">POST /api/hooks/cf-release</code>),
              guaranteed <code className="mono">&ge; {health?.minRetryFailedCount ?? 1}</code> rerun on failure
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              className="btn btn-sm"
              onClick={() => triggerReleaseCheck(false)}
              disabled={checkingRelease}
            >
              {checkingRelease ? "Checking npm..." : "Check npm for cf Release"}
            </button>
          </div>
        </div>

        {releaseError && (
          <div className="pill fail" style={{ marginBottom: 10 }}>
            {releaseError}
          </div>
        )}

        {releaseCheckRes && (
          <div className="terminal" style={{ marginBottom: 12 }}>
            {`npm dist-tag "${releaseCheckRes.distTag}" = cf@${releaseCheckRes.currentVersion} · new=${String(releaseCheckRes.isNewRelease)} · triggered=${String(releaseCheckRes.triggered)}${releaseCheckRes.runId ? ` · runId=${releaseCheckRes.runId}` : ""}${releaseCheckRes.reason ? ` (${releaseCheckRes.reason})` : ""}`}
          </div>
        )}

        <div className="grid-2">
          <div style={{ background: "var(--bg-surface)", padding: 12, borderRadius: 8 }}>
            <div className="kpi-label">Latest Seen cf Version</div>
            <div className="mono" style={{ fontSize: 18, fontWeight: 700, marginTop: 4 }}>
              v{health?.lastSeenCfVersion ?? health?.cfTargetVersion ?? "latest"}
            </div>
            <div className="card-sub" style={{ marginTop: 4 }}>
              Every failing/partial task or framework automatically reruns in a fresh Container DO.
            </div>
          </div>
          <div style={{ background: "var(--bg-surface)", padding: 12, borderRadius: 8 }}>
            <div className="kpi-label">Recent Detected Releases ({releases.length})</div>
            {releases.length === 0 ? (
              <div className="card-sub" style={{ marginTop: 6 }}>
                No cf releases recorded yet. Click <strong>Check npm for cf Release</strong>.
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 6 }}>
                {releases.slice(0, 4).map((rel) => (
                  <div
                    key={rel.version}
                    className="mono"
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: 8,
                      fontSize: 11,
                    }}
                  >
                    <span>
                      cf@{rel.version} ({rel.source})
                      {rel.migrationRunId && (
                        <>
                          {" · "}
                          <a
                            style={{ color: "var(--accent)", textDecoration: "none" }}
                            {...linkProps({
                              page: "migrations",
                              runId: rel.migrationRunId,
                              hash: "diff",
                            })}
                          >
                            {rel.migrationRunId}
                          </a>
                        </>
                      )}
                    </span>
                    <span className={`pill ${rel.status === "completed" || rel.status === "triggered" ? "pass" : "partial"}`}>
                      {rel.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
