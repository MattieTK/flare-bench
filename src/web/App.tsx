import { useCallback, useEffect, useState } from "react";
import type {
  CfReleaseRecord,
  EvalRunSummary,
  EvalTaskSpec,
  FrameworkMigrationSpec,
  FrameworkPopularityMeta,
  LeaderboardRow,
  MigrationHistoryResponse,
  MigrationRunSummary,
} from "@flare-bench/core";
import { api, type HealthInfo } from "./api.ts";
import { AgentLeaderboard } from "./components/AgentLeaderboard.tsx";
import { MigrationMatrix } from "./components/MigrationMatrix.tsx";
import { Overview } from "./components/Overview.tsx";
import { RunLauncher } from "./components/RunLauncher.tsx";
import { useRouter } from "./hooks/useRouter.ts";
import { getRouteTitle } from "./utils/router.ts";

export function App() {
  const { route, externalHashSeq, navigate, setHash, linkProps } = useRouter();
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [tasks, setTasks] = useState<EvalTaskSpec[]>([]);
  const [frameworks, setFrameworks] = useState<FrameworkMigrationSpec[]>([]);
  const [popularityMeta, setPopularityMeta] =
    useState<FrameworkPopularityMeta | null>(null);
  const [leaderboard, setLeaderboard] = useState<LeaderboardRow[]>([]);
  const [evalRuns, setEvalRuns] = useState<EvalRunSummary[]>([]);
  const [migRuns, setMigRuns] = useState<MigrationRunSummary[]>([]);
  const [latestMig, setLatestMig] = useState<MigrationRunSummary | null>(null);
  const [migHistory, setMigHistory] =
    useState<MigrationHistoryResponse | null>(null);
  const [releases, setReleases] = useState<CfReleaseRecord[]>([]);
  const [loading, setLoading] = useState(true);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [h, t, f, lb, er, mr, lm, mh, rel] = await Promise.all([
        api.health().catch(() => null),
        api.tasks().catch(() => ({ tasks: [] })),
        api.frameworks().catch(() => ({ frameworks: [], popularityMeta: undefined })),
        api.leaderboard().catch(() => ({ leaderboard: [] })),
        api.listEvalRuns().catch(() => ({ runs: [] })),
        api.listMigrationRuns().catch(() => ({ runs: [] })),
        api.getLatestMigration().catch(() => ({ run: null })),
        api.getMigrationHistory().catch(() => null),
        api.listReleases().catch(() => ({ releases: [], lastSeenVersion: null })),
      ]);
      setHealth(h);
      setTasks(t.tasks);
      setFrameworks(f.frameworks);
      setPopularityMeta(f.popularityMeta ?? null);
      setLeaderboard(lb.leaderboard);
      setEvalRuns(er.runs);
      setMigRuns(mr.runs);
      setLatestMig(lm.run);
      setMigHistory(mh);
      setReleases(rel.releases);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const frameworkName =
      route.page === "migration-framework"
        ? frameworks.find((f) => f.id === route.frameworkId)?.name
        : undefined;
    const taskName =
      route.page === "eval-task"
        ? tasks.find((t) => t.id === route.taskId)?.name
        : undefined;
    document.title = getRouteTitle(route, { frameworkName, taskName });
  }, [route, frameworks, tasks]);

  const activeNav =
    route.page === "evals" || route.page === "eval-task"
      ? "evals"
      : route.page === "migrations" || route.page === "migration-framework"
        ? "migrations"
        : route.page === "launch"
          ? "launch"
          : "overview";

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="topbar-left">
            <a className="brand brand-link" {...linkProps({ page: "overview", hash: "" })}>
              <div className="brand-mark">fb</div>
              <span>flare-bench</span>
            </a>

            <nav className="nav-tabs" aria-label="Primary sections">
              <a
                className={`nav-tab ${activeNav === "overview" ? "active" : ""}`}
                {...linkProps({ page: "overview", hash: "" })}
              >
                Overview
              </a>
              <a
                className={`nav-tab ${activeNav === "evals" ? "active" : ""}`}
                {...linkProps({ page: "evals", hash: "" })}
              >
                Evals
              </a>
              <a
                className={`nav-tab ${activeNav === "migrations" ? "active" : ""}`}
                {...linkProps({ page: "migrations", hash: "" })}
              >
                Migrations
              </a>
              <a
                className={`nav-tab ${activeNav === "launch" ? "active" : ""}`}
                {...linkProps({ page: "launch", hash: "" })}
              >
                Run
              </a>
            </nav>
          </div>

          <div className="topbar-meta">
            <div
              className="health-pill mono"
              title={health?.ok ? `workerd (${health.env})` : "Worker offline"}
            >
              <span className={`dot ${health?.ok ? "" : "err"}`} />
              {health?.ok
                ? `cf ${health.lastSeenCfVersion ?? health.cfTargetVersion ?? "latest"}`
                : "offline"}
            </div>
            <button className="btn btn-sm" onClick={loadAll} disabled={loading}>
              {loading ? "Syncing…" : "Refresh"}
            </button>
          </div>
        </div>
      </header>

      <main className="main-wrap">
        {route.page === "overview" && (
          <Overview
            health={health}
            leaderboard={leaderboard}
            tasks={tasks}
            frameworks={frameworks}
            latestMigration={latestMig}
            migrationHistory={migHistory}
            releases={releases}
            totalEvalRuns={evalRuns.length}
            routeHash={route.hash}
            externalHashSeq={externalHashSeq}
            navigate={navigate}
            onSetHash={setHash}
            linkProps={linkProps}
            onRefresh={loadAll}
          />
        )}
        {(route.page === "evals" || route.page === "eval-task") && (
          <AgentLeaderboard
            leaderboard={leaderboard}
            tasks={tasks}
            runs={evalRuns}
            route={route}
            loading={loading}
            externalHashSeq={externalHashSeq}
            navigate={navigate}
            setHash={setHash}
            linkProps={linkProps}
          />
        )}
        {(route.page === "migrations" || route.page === "migration-framework") && (
          <MigrationMatrix
            frameworks={frameworks}
            popularityMeta={popularityMeta}
            onRefreshPopularity={async () => {
              const res = await api.refreshPopularity();
              setFrameworks(res.frameworks);
              setPopularityMeta(res.popularityMeta ?? null);
            }}
            runs={migRuns}
            latestRun={latestMig}
            history={migHistory}
            route={route}
            loading={loading}
            externalHashSeq={externalHashSeq}
            navigate={navigate}
            setHash={setHash}
            linkProps={linkProps}
          />
        )}
        {route.page === "launch" && (
          <RunLauncher
            tasks={tasks}
            frameworks={frameworks}
            route={route}
            externalHashSeq={externalHashSeq}
            navigate={navigate}
            setHash={setHash}
            onRefresh={loadAll}
          />
        )}
      </main>
    </div>
  );
}
