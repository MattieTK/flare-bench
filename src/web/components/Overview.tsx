import { useMemo, useState } from "react";
import type {
  CfReleaseRecord,
  EvalTaskSpec,
  FrameworkMigrationSpec,
  LeaderboardRow,
  MigrationHistoryResponse,
  MigrationRunSummary,
  MigrationStageName,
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

const STAGE_KEYS: readonly MigrationStageName[] = [
  "generate",
  "migrate",
  "audit",
  "build",
  "deploy_dry_run",
  "workers_check",
  "smoke_test",
];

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

  const resultsById = useMemo(
    () =>
      new Map(
        (latestMigration?.results ?? []).map((r) => [r.frameworkId, r]),
      ),
    [latestMigration],
  );

  const previewFrameworks = useMemo(
    () => frameworks.slice(0, 6),
    [frameworks],
  );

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

  return (
    <>
      <section className="kpi-band">
        <div className="kpi-cell">
          <div className="kpi-label">Top eval score</div>
          <div className="kpi-val mono">
            {topModel ? (
              <>
                {topModel.compositeScore.toFixed(1)}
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
              ? `${topModel.model} · ${topModel.tasksPassed}/${topModel.tasksAttempted} passed`
              : "No eval runs yet"}
          </div>
        </div>

        <div className="kpi-cell">
          <div className="kpi-label">Lowest cost / 1M ops</div>
          <div className="kpi-val mono">
            {lowestCost ? `$${lowestCost.avgCostPer1M.toFixed(3)}` : "—"}
          </div>
          <div className="kpi-foot">
            {lowestCost
              ? `${lowestCost.model} · ${lowestCost.avgP99Ms.toFixed(1)}ms p99`
              : `${tasks.length} eval tasks configured`}
          </div>
        </div>

        <div className="kpi-cell">
          <div className="kpi-label">Migration pass rate</div>
          <div className="kpi-val mono">
            {latestMigration ? (
              <>
                {latestMigration.passed}/{latestMigration.totalFrameworks}
                <span style={{ fontSize: 13, fontWeight: 500, color: "var(--emerald)" }}>
                  {migPassRate}%
                </span>
              </>
            ) : (
              `0/${frameworks.length}`
            )}
          </div>
          <div className="kpi-foot">
            {latestMigration
              ? `cf ${latestMigration.cfVersion} · ${latestMigration.partial} partial, ${latestMigration.failed} fail`
              : `${frameworks.length} frameworks tracked`}
          </div>
        </div>

        <div className="kpi-cell">
          <div className="kpi-label">Eval runs</div>
          <div className="kpi-val mono">{totalEvalRuns}</div>
          <div className="kpi-foot">
            {tasks.length} tasks · {releases.length} cf releases tracked
          </div>
        </div>
      </section>

      <section className="split-band">
        <div className="band-pane">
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
            embedded
          />
        </div>

        <div className="band-pane">
          <div className="card-header">
            <div>
              <h3 className="card-title">Eval scores</h3>
              <div className="card-sub">
                Correctness-gated score (0–100) and $/1M ops
              </div>
            </div>
            <a
              className="link-subtle"
              {...linkProps({ page: "evals", hash: "" })}
            >
              Leaderboard →
            </a>
          </div>
          {leaderboard.length === 0 ? (
            <div className="empty-box">
              No eval runs yet. Run{" "}
              <code className="mono">pnpm bench:eval verify-reference</code>.
            </div>
          ) : (
            <div className="eval-rows">
              {leaderboard.slice(0, 6).map((row) => {
                const isRef = row.provider === "reference";
                return (
                  <div
                    key={`${row.provider}:${row.model}`}
                    className="eval-row"
                    style={{ cursor: "pointer" }}
                    onClick={() =>
                      navigate({
                        page: "evals",
                        runId: row.latestRunId,
                        hash: "",
                      })
                    }
                  >
                    <div className="eval-model" title={row.model}>
                      {row.model}
                    </div>
                    <div className="eval-track">
                      <div
                        className={`eval-fill ${isRef ? "ref" : ""}`}
                        style={{ width: `${Math.min(100, row.compositeScore)}%` }}
                      />
                    </div>
                    <div className="eval-meta mono">
                      <strong>{row.compositeScore.toFixed(1)}</strong>
                      <span className="cost">${row.avgCostPer1M.toFixed(2)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      <section className="section-band">
        <div className="card-header">
          <div>
            <h3 className="card-title">Migration matrix</h3>
            <div className="card-sub">
              Top frameworks by 30-day npm downloads · dots show Gen, Mig, Aud, Bld, Dry, Chk, Smk
            </div>
          </div>
          <a
            className="link-subtle"
            {...linkProps({ page: "migrations", hash: "" })}
          >
            View all {frameworks.length} →
          </a>
        </div>

        {previewFrameworks.length === 0 ? (
          <div className="empty-box">
            No migration sweeps yet. Run{" "}
            <code className="mono">pnpm bench:migrate run --docker</code>.
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Framework</th>
                  <th>npm rank</th>
                  <th>Pipeline (7 stages)</th>
                  <th>Status</th>
                  <th style={{ textAlign: "right" }}>Bundle</th>
                  <th style={{ textAlign: "right" }}>TTFB</th>
                  <th>Failure</th>
                </tr>
              </thead>
              <tbody>
                {previewFrameworks.map((fw) => {
                  const res = resultsById.get(fw.id);
                  const stageMap = new Map(
                    (res?.stages ?? []).map((s) => [s.stage, s]),
                  );
                  const pop = fw.popularity;
                  return (
                    <tr
                      key={fw.id}
                      className="clickable"
                      onClick={() =>
                        navigate({
                          page: "migration-framework",
                          frameworkId: fw.id,
                          ...(latestMigration?.id ? { runId: latestMigration.id } : {}),
                          hash: "",
                        })
                      }
                    >
                      <td>
                        <strong>{fw.name}</strong>
                        <span
                          className="mono"
                          style={{ fontSize: 11.5, color: "var(--text-dim)", marginLeft: 8 }}
                        >
                          {fw.generatorPackage}
                        </span>
                      </td>
                      <td className="mono" style={{ color: "var(--text-muted)" }}>
                        {pop?.npmRank != null
                          ? `#${pop.npmRank} · ${pop.tier ?? "—"}`
                          : pop?.method === "non-npm"
                            ? "Non-npm"
                            : "Fixture"}
                      </td>
                      <td>
                        <div className="stage-dots">
                          {STAGE_KEYS.map((key) => {
                            const st = stageMap.get(key);
                            const cls = st ? st.status : "empty";
                            const tip = st
                              ? `${key}: ${st.status} — ${st.summary}`
                              : `${key}: not run`;
                            return (
                              <span
                                key={key}
                                className={`stage-dot ${cls}`}
                                title={tip}
                              />
                            );
                          })}
                        </div>
                      </td>
                      <td>
                        {res ? (
                          <span className={`status-text ${res.status}`}>
                            {res.status}
                          </span>
                        ) : (
                          <span className="status-text skip">not run</span>
                        )}
                      </td>
                      <td className="mono" style={{ textAlign: "right" }}>
                        {res && res.bundleGzipBytes > 0
                          ? `${(res.bundleGzipBytes / 1024).toFixed(1)} KB`
                          : "—"}
                      </td>
                      <td className="mono" style={{ textAlign: "right" }}>
                        {res && res.smokeTtfbMs > 0
                          ? `${res.smokeTtfbMs.toFixed(0)} ms`
                          : "—"}
                      </td>
                      <td className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        {res && res.failureClass !== "none" ? res.failureClass : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="split-band even last">
        <div className="band-pane" id="probe">
          <div className="card-header" style={{ marginBottom: 12 }}>
            <div>
              <h3 className="card-title">
                Dynamic Worker probe
                <SectionHashAnchor
                  hash="probe"
                  title="Copy link to Dynamic Worker probe"
                  onSetHash={onSetHash}
                />
              </h3>
              <div className="card-sub">
                Isolated <code className="mono">env.LOADER</code> check with outbound fetch disabled
              </div>
            </div>
            <button
              className="btn btn-primary btn-sm"
              onClick={triggerProbe}
              disabled={probing}
            >
              {probing ? "Running…" : "Run probe"}
            </button>
          </div>
          {probeError && (
            <div className="pill fail" style={{ marginBottom: 10 }}>
              {probeError}
            </div>
          )}
          {probe && (
            <div className="kv-strip mono">
              <div>
                <span className="kv-k">Load</span>
                {probe.loadMs} ms
              </div>
              <div>
                <span className="kv-k">Cold / p50</span>
                {probe.coldMs} / {probe.p50Ms} ms
              </div>
              <div>
                <span className="kv-k">Warm p99 ({probe.iterations}x)</span>
                {probe.p99Ms} ms
              </div>
              <div>
                <span className="kv-k">Outbound</span>
                <span className={`status-text ${probe.egressBlocked ? "pass" : "fail"}`}>
                  {probe.egressBlocked ? "Blocked" : "Allowed"}
                </span>
              </div>
            </div>
          )}
        </div>

        <div className="band-pane" id="releases">
          <div className="card-header" style={{ marginBottom: 12 }}>
            <div>
              <h3 className="card-title">
                cf releases
                <SectionHashAnchor
                  hash="releases"
                  title="Copy link to cf releases"
                  onSetHash={onSetHash}
                />
              </h3>
              <div className="card-sub">
                Polls npm every 15m · daily sweep 04:00 UTC · failed targets retry {health?.minRetryFailedCount ?? 1}x
              </div>
            </div>
            <button
              className="btn btn-sm"
              onClick={() => triggerReleaseCheck(false)}
              disabled={checkingRelease}
            >
              {checkingRelease ? "Checking…" : "Check npm"}
            </button>
          </div>

          {releaseError && (
            <div className="pill fail" style={{ marginBottom: 10 }}>
              {releaseError}
            </div>
          )}

          {releaseCheckRes && (
            <div className="terminal" style={{ marginBottom: 10 }}>
              {`cf@${releaseCheckRes.currentVersion} (${releaseCheckRes.distTag}) · new=${String(releaseCheckRes.isNewRelease)} · triggered=${String(releaseCheckRes.triggered)}${releaseCheckRes.runId ? ` · ${releaseCheckRes.runId}` : ""}${releaseCheckRes.reason ? ` (${releaseCheckRes.reason})` : ""}`}
            </div>
          )}

          {releases.length === 0 ? (
            <div className="card-sub mono">
              Latest seen: v{health?.lastSeenCfVersion ?? health?.cfTargetVersion ?? "latest"} · no release events recorded yet.
            </div>
          ) : (
            <div className="release-list mono">
              {releases.slice(0, 4).map((rel) => (
                <div key={rel.version} className="release-row">
                  <span>
                    cf@{rel.version}{" "}
                    <span style={{ color: "var(--text-dim)" }}>· {rel.source}</span>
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
                  <span
                    className={`status-text ${
                      rel.status === "completed" || rel.status === "triggered"
                        ? "pass"
                        : "partial"
                    }`}
                  >
                    {rel.status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </>
  );
}
