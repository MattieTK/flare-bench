import { useCallback, useEffect, useState } from "react";
import type {
  CfReleaseRecord,
  EvalRunSummary,
  EvalTaskSpec,
  FrameworkMigrationSpec,
  LeaderboardRow,
  MigrationRunSummary,
} from "@flare-bench/core";
import { api, type HealthInfo } from "./api.ts";
import { AgentLeaderboard } from "./components/AgentLeaderboard.tsx";
import { MigrationMatrix } from "./components/MigrationMatrix.tsx";
import { Overview } from "./components/Overview.tsx";
import { RunLauncher } from "./components/RunLauncher.tsx";

type Tab = "overview" | "evals" | "migrations" | "launch";

export function App() {
  const [tab, setTab] = useState<Tab>("overview");
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [tasks, setTasks] = useState<EvalTaskSpec[]>([]);
  const [frameworks, setFrameworks] = useState<FrameworkMigrationSpec[]>([]);
  const [leaderboard, setLeaderboard] = useState<LeaderboardRow[]>([]);
  const [evalRuns, setEvalRuns] = useState<EvalRunSummary[]>([]);
  const [migRuns, setMigRuns] = useState<MigrationRunSummary[]>([]);
  const [latestMig, setLatestMig] = useState<MigrationRunSummary | null>(null);
  const [releases, setReleases] = useState<CfReleaseRecord[]>([]);
  const [loading, setLoading] = useState(true);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [h, t, f, lb, er, mr, lm, rel] = await Promise.all([
        api.health().catch(() => null),
        api.tasks().catch(() => ({ tasks: [] })),
        api.frameworks().catch(() => ({ frameworks: [] })),
        api.leaderboard().catch(() => ({ leaderboard: [] })),
        api.listEvalRuns().catch(() => ({ runs: [] })),
        api.listMigrationRuns().catch(() => ({ runs: [] })),
        api.getLatestMigration().catch(() => ({ run: null })),
        api.listReleases().catch(() => ({ releases: [], lastSeenVersion: null })),
      ]);
      setHealth(h);
      setTasks(t.tasks);
      setFrameworks(f.frameworks);
      setLeaderboard(lb.leaderboard);
      setEvalRuns(er.runs);
      setMigRuns(mr.runs);
      setLatestMig(lm.run);
      setReleases(rel.releases);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">fb</div>
          <div>
            <div>flare-bench</div>
            <div style={{ fontSize: 11, color: "var(--text-muted)", fontWeight: 400 }}>
              Cloudflare Edge Platform & cf CLI Benchmark Suite
            </div>
          </div>
        </div>

        <nav className="nav-tabs">
          <button
            className={`nav-tab ${tab === "overview" ? "active" : ""}`}
            onClick={() => setTab("overview")}
          >
            Overview
          </button>
          <button
            className={`nav-tab ${tab === "evals" ? "active" : ""}`}
            onClick={() => setTab("evals")}
          >
            Agent Benchmarks
          </button>
          <button
            className={`nav-tab ${tab === "migrations" ? "active" : ""}`}
            onClick={() => setTab("migrations")}
          >
            cf Migration Matrix
          </button>
          <button
            className={`nav-tab ${tab === "launch" ? "active" : ""}`}
            onClick={() => setTab("launch")}
          >
            Run & Live Logs
          </button>
        </nav>

        <div className="topbar-meta">
          <div className="health-pill mono">
            <span className={`dot ${health?.ok ? "" : "err"}`} />
            {health?.ok
              ? `workerd · ${health.env} · cf ${health.cfTargetVersion ?? "1.0"}`
              : "worker offline"}
          </div>
          <button className="btn btn-sm" onClick={loadAll} disabled={loading}>
            {loading ? "Syncing..." : "Refresh"}
          </button>
        </div>
      </header>

      <main className="main-wrap">
        {tab === "overview" && (
          <Overview
            health={health}
            leaderboard={leaderboard}
            tasks={tasks}
            frameworks={frameworks}
            latestMigration={latestMig}
            releases={releases}
            totalEvalRuns={evalRuns.length}
            onNavigate={setTab}
            onRefresh={loadAll}
          />
        )}
        {tab === "evals" && (
          <AgentLeaderboard
            leaderboard={leaderboard}
            tasks={tasks}
            runs={evalRuns}
          />
        )}
        {tab === "migrations" && (
          <MigrationMatrix
            frameworks={frameworks}
            runs={migRuns}
            latestRun={latestMig}
          />
        )}
        {tab === "launch" && (
          <RunLauncher
            tasks={tasks}
            frameworks={frameworks}
            onRefresh={loadAll}
          />
        )}
      </main>
    </div>
  );
}
