import { useEffect, useMemo, useState } from "react";
import type {
  AudienceTier,
  FrameworkMigrationDelta,
  FrameworkMigrationSpec,
  FrameworkPopularityMeta,
  MigrationHistoryResponse,
  MigrationRunDiff,
  MigrationRunSummary,
  MigrationStageName,
} from "@flare-bench/core";
import { api } from "../api.ts";
import {
  useScrollToElement,
  type RouterControls,
} from "../hooks/useRouter.ts";
import { buildAppUrl, type AppRoute } from "../utils/router.ts";
import { InfoTooltip, type TooltipOutcomes } from "./InfoTooltip.tsx";
import { MigrationDiffCard } from "./MigrationDiffCard.tsx";
import { MigrationFrameworkDetail } from "./MigrationFrameworkDetail.tsx";
import { MigrationTrendChart } from "./MigrationTrendChart.tsx";
import { ShareLinkButton } from "./ShareButton.tsx";

type MatrixFilter =
  | "all"
  | AudienceTier
  | "cf-registry"
  | "non-npm"
  | "improved"
  | "regressed";
type MatrixSort = "popularity" | "generator" | "core" | "status";

const VALID_MATRIX_FILTERS = new Set<string>([
  "all",
  "T1",
  "T2",
  "T3",
  "T4",
  "T5",
  "cf-registry",
  "non-npm",
  "improved",
  "regressed",
]);

const VALID_MATRIX_SORTS = new Set<string>([
  "popularity",
  "generator",
  "core",
  "status",
]);

function parseMatrixFilter(raw?: string): MatrixFilter {
  return raw && VALID_MATRIX_FILTERS.has(raw) ? (raw as MatrixFilter) : "all";
}

function parseMatrixSort(raw?: string): MatrixSort {
  return raw && VALID_MATRIX_SORTS.has(raw) ? (raw as MatrixSort) : "popularity";
}

function formatCompactDownloads(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(n);
}

interface MigrationMatrixProps {
  frameworks: FrameworkMigrationSpec[];
  popularityMeta?: FrameworkPopularityMeta | null;
  onRefreshPopularity?: () => Promise<void>;
  runs: MigrationRunSummary[];
  latestRun: MigrationRunSummary | null;
  history: MigrationHistoryResponse | null;
  route: AppRoute;
  loading: boolean;
  externalHashSeq: number;
  navigate: RouterControls["navigate"];
  setHash: RouterControls["setHash"];
  linkProps: RouterControls["linkProps"];
}

const STAGES: Array<{
  key: MigrationStageName;
  label: string;
  title: string;
  command: string;
  description: string;
  outcomes: TooltipOutcomes;
}> = [
  {
    key: "generate",
    label: "Gen",
    title: "1 · Project scaffold",
    command: "npx create-<framework>@latest ... (+ npm install)",
    description:
      "Scaffolds a fresh project in an isolated container with the upstream CLI and installs dependencies.",
    outcomes: {
      pass: "Project scaffolded and dependencies installed (exit 0).",
      fail: "Upstream CLI or npm install failed or timed out.",
    },
  },
  {
    key: "migrate",
    label: "Mig",
    title: "2 · cf setup",
    command: "cf init .   (or: cf migrate --force)",
    description:
      "Runs `cf init .` (or `cf migrate --force` on Wrangler apps) to add adapters and `cloudflare.config.ts`. Skips if native.",
    outcomes: {
      pass: "Configured for Workers or already had native `cloudflare.config.ts`.",
      fail: "Framework unsupported, detection failed, or non-zero exit.",
    },
  },
  {
    key: "audit",
    label: "Aud",
    title: "3 · Config audit",
    command: "flare-bench static audit",
    description:
      "Checks `cloudflare.config.ts`, `compatibilityDate`, `\"type\": \"module\"`, `cf` scripts, `.gitignore`, expected adapter, TODOs, and conflicting adapters.",
    outcomes: {
      pass: "All required static checks passed.",
      fail: "Missing config, module type, or adapter (marks Partial if build succeeds).",
    },
  },
  {
    key: "build",
    label: "Bld",
    title: "4 · Production build",
    command: "cf build",
    description:
      "Builds Build Output v1 (`.cloudflare/output/v1/config.json`) and records gzip bundle and asset sizes.",
    outcomes: {
      pass: "`cf build` exited 0 with valid Build Output v1.",
      fail: "Build failed or did not emit `.cloudflare/output/v1/config.json`.",
    },
  },
  {
    key: "deploy_dry_run",
    label: "Dry",
    title: "5 · Deploy dry-run",
    command: "cf deploy --prebuilt --dry-run",
    description:
      "Validates bundle, assets, bindings, DO exports, and compatibility flags offline.",
    outcomes: {
      pass: "Passed offline preflight checks.",
      fail: "Rejected bundle, config, or entrypoint.",
      skip: "Skipped because build failed.",
    },
  },
  {
    key: "workers_check",
    label: "Chk",
    title: "6 · Startup check",
    command: "cf workers check --prebuilt",
    description:
      "Boots the Worker bundle in `workerd` to check top-level startup and CPU time.",
    outcomes: {
      pass: "Isolate booted cleanly within startup limits.",
      fail: "Boot error, incompatible API, or exceeded startup CPU.",
      skip: "Assets-only static build or earlier build failure.",
    },
  },
  {
    key: "smoke_test",
    label: "Smk",
    title: "7 · Dev smoke test",
    command: "cf dev --port <port> + HTTP GET",
    description:
      "Starts `cf dev`, checks each smoke route for HTTP 200 and expected markers, and records TTFB.",
    outcomes: {
      pass: "All smoke routes returned 200 with expected content.",
      fail: "`cf dev` crashed, timed out, or returned wrong content.",
      skip: "Skipped because build failed.",
    },
  },
];

export function MigrationMatrix({
  frameworks,
  popularityMeta,
  onRefreshPopularity,
  runs,
  latestRun,
  history,
  route,
  loading,
  externalHashSeq,
  navigate,
  setHash,
  linkProps,
}: MigrationMatrixProps) {
  const urlRunId =
    route.page === "migrations" || route.page === "migration-framework"
      ? route.runId
      : undefined;
  const urlBaseRunId = route.page === "migrations" ? route.base : undefined;
  const selectedRunId = urlRunId || latestRun?.id || runs[0]?.id || "";
  const filter: MatrixFilter =
    route.page === "migrations" ? parseMatrixFilter(route.tier) : "all";
  const sortBy: MatrixSort =
    route.page === "migrations" ? parseMatrixSort(route.sort) : "popularity";
  const selectedFrameworkId =
    route.page === "migration-framework" ? route.frameworkId : null;

  const scrollTarget =
    route.page === "migrations" &&
    (route.hash === "trend" || route.hash === "diff")
      ? route.hash
      : null;
  useScrollToElement(scrollTarget, externalHashSeq);

  const [runDetail, setRunDetail] = useState<MigrationRunSummary | null>(
    latestRun,
  );
  const [diff, setDiff] = useState<MigrationRunDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [refreshingPop, setRefreshingPop] = useState(false);

  useEffect(() => {
    if (!selectedRunId) return;
    if (latestRun?.id === selectedRunId && latestRun.results) {
      setRunDetail(latestRun);
      return;
    }
    let active = true;
    api
      .getMigrationRun(selectedRunId)
      .then(({ run }) => {
        if (!active) return;
        setRunDetail(run);
      })
      .catch(() => {
        if (active) setRunDetail(latestRun);
      });
    return () => {
      active = false;
    };
  }, [selectedRunId, latestRun]);

  useEffect(() => {
    if (!selectedRunId || selectedFrameworkId) return;
    if (
      !urlBaseRunId &&
      history?.latestDiff &&
      history.latestDiff.headRun.id === selectedRunId
    ) {
      setDiff(history.latestDiff);
      setDiffLoading(false);
      return;
    }

    let active = true;
    setDiffLoading(true);
    api
      .getMigrationDiff({
        ...(urlBaseRunId ? { base: urlBaseRunId } : {}),
        head: selectedRunId,
      })
      .then((res) => {
        if (!active) return;
        setDiff(res.diff);
      })
      .catch(() => {
        if (active) setDiff(null);
      })
      .finally(() => {
        if (active) setDiffLoading(false);
      });

    return () => {
      active = false;
    };
  }, [selectedRunId, urlBaseRunId, selectedFrameworkId, history?.latestDiff]);

  const resultsById = useMemo(
    () => new Map((runDetail?.results ?? []).map((r) => [r.frameworkId, r])),
    [runDetail],
  );

  const deltaById = useMemo(
    () =>
      new Map<string, FrameworkMigrationDelta>(
        (diff?.deltas ?? []).map((d) => [d.frameworkId, d]),
      ),
    [diff],
  );

  const visibleFrameworks = useMemo(() => {
    const filtered = frameworks.filter((f) => {
      if (filter === "all") return true;
      if (filter === "improved") {
        return deltaById.get(f.id)?.change === "improved";
      }
      if (filter === "regressed") {
        return deltaById.get(f.id)?.change === "regressed";
      }
      if (filter === "cf-registry") {
        return (
          f.cfRegistryStatus !== undefined &&
          f.cfRegistryStatus !== "unregistered"
        );
      }
      if (filter === "non-npm") {
        return (
          f.popularity?.method === "non-npm" ||
          f.popularity?.method === "fixture" ||
          !f.audienceTier
        );
      }
      return f.audienceTier === filter;
    });

    const rankNum = (fw: FrameworkMigrationSpec) =>
      fw.popularity?.npmRank ??
      (fw.popularity?.method === "non-npm" ? 10_000 : 20_000);

    return [...filtered].sort((a, b) => {
      if (sortBy === "generator") {
        const ga = a.popularity?.effectiveGeneratorDownloads30d ?? -1;
        const gb = b.popularity?.effectiveGeneratorDownloads30d ?? -1;
        if (gb !== ga) return gb - ga;
        return rankNum(a) - rankNum(b);
      }
      if (sortBy === "core") {
        const ca = a.popularity?.coreDownloads30d ?? -1;
        const cb = b.popularity?.coreDownloads30d ?? -1;
        if (cb !== ca) return cb - ca;
        return rankNum(a) - rankNum(b);
      }
      if (sortBy === "status") {
        const weight = (fw: FrameworkMigrationSpec) => {
          const st = resultsById.get(fw.id)?.status;
          if (st === "pass") return 0;
          if (st === "partial") return 1;
          if (st === "fail") return 2;
          return 3;
        };
        const d = weight(a) - weight(b);
        if (d !== 0) return d;
        return rankNum(a) - rankNum(b);
      }
      return rankNum(a) - rankNum(b);
    });
  }, [frameworks, filter, sortBy, resultsById, deltaById]);

  const selectedSpec = selectedFrameworkId
    ? frameworks.find((f) => f.id === selectedFrameworkId) ?? null
    : null;

  if (selectedFrameworkId) {
    const backRoute: AppRoute = {
      page: "migrations",
      ...(urlRunId ? { runId: urlRunId } : {}),
      hash: "",
    };

    if (!selectedSpec) {
      if (loading && frameworks.length === 0) {
        return (
          <div className="card">
            <div className="empty-box">Loading framework catalog…</div>
          </div>
        );
      }
      return (
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">Framework not found</h3>
              <div className="card-sub mono">
                Unknown framework: {selectedFrameworkId}
              </div>
            </div>
            <a className="btn btn-sm" {...linkProps(backRoute)}>
              ← Matrix
            </a>
          </div>
        </div>
      );
    }

    const navList = visibleFrameworks.some((f) => f.id === selectedSpec.id)
      ? visibleFrameworks
      : frameworks;
    const selectedIndex = navList.findIndex((f) => f.id === selectedSpec.id);
    const prevFw =
      navList.length > 0
        ? navList[(selectedIndex - 1 + navList.length) % navList.length]
        : undefined;
    const nextFw =
      navList.length > 0
        ? navList[(selectedIndex + 1) % navList.length]
        : undefined;

    const siblingRoute = (targetId: string): AppRoute => ({
      page: "migration-framework",
      frameworkId: targetId,
      ...(urlRunId ? { runId: urlRunId } : {}),
      hash: "",
    });

    return (
      <MigrationFrameworkDetail
        spec={selectedSpec}
        result={resultsById.get(selectedSpec.id)}
        run={runDetail}
        routeHash={route.hash}
        externalHashSeq={externalHashSeq}
        onSetHash={setHash}
        backLinkProps={linkProps(backRoute)}
        prevLinkProps={prevFw ? linkProps(siblingRoute(prevFw.id)) : undefined}
        nextLinkProps={nextFw ? linkProps(siblingRoute(nextFw.id)) : undefined}
      />
    );
  }

  const filterOptions: Array<{ key: MatrixFilter; label: string }> = [
    { key: "all", label: `All (${frameworks.length})` },
    {
      key: "T1",
      label: `T1 (${frameworks.filter((f) => f.audienceTier === "T1").length})`,
    },
    {
      key: "T2",
      label: `T2 (${frameworks.filter((f) => f.audienceTier === "T2").length})`,
    },
    {
      key: "T3",
      label: `T3 (${frameworks.filter((f) => f.audienceTier === "T3").length})`,
    },
    {
      key: "T4",
      label: `T4 (${frameworks.filter((f) => f.audienceTier === "T4").length})`,
    },
    {
      key: "T5",
      label: `T5 (${frameworks.filter((f) => f.audienceTier === "T5").length})`,
    },
    {
      key: "non-npm",
      label: `Non-npm (${frameworks.filter((f) => f.popularity?.method === "non-npm" || f.popularity?.method === "fixture" || !f.audienceTier).length})`,
    },
    {
      key: "cf-registry",
      label: `In cf registry (${frameworks.filter((f) => f.cfRegistryStatus !== undefined && f.cfRegistryStatus !== "unregistered").length})`,
    },
    ...(diff && (diff.improvedCount > 0 || filter === "improved")
      ? [{ key: "improved" as const, label: `Improved (${diff.improvedCount})` }]
      : []),
    ...(diff && (diff.regressedCount > 0 || filter === "regressed")
      ? [{ key: "regressed" as const, label: `Regressed (${diff.regressedCount})` }]
      : []),
  ];

  const shareUrl = buildAppUrl({
    page: "migrations",
    ...(selectedRunId ? { runId: selectedRunId } : {}),
    ...(urlBaseRunId ? { base: urlBaseRunId } : {}),
    ...(filter !== "all" ? { tier: filter } : {}),
    ...(sortBy !== "popularity" ? { sort: sortBy } : {}),
    hash: route.hash,
  });

  const handleRefreshPopularity = async () => {
    if (!onRefreshPopularity) return;
    setRefreshingPop(true);
    try {
      await onRefreshPopularity();
    } finally {
      setRefreshingPop(false);
    }
  };

  return (
    <>
      <MigrationTrendChart
        history={history}
        selectedRunId={selectedRunId}
        onSelectRun={(runId) =>
          navigate({
            page: "migrations",
            runId,
            ...(filter !== "all" ? { tier: filter } : {}),
            ...(sortBy !== "popularity" ? { sort: sortBy } : {}),
            hash: "diff",
          })
        }
        id="trend"
        hash="trend"
        onSetHash={setHash}
      />

      <MigrationDiffCard
        diff={diff}
        loading={diffLoading}
        runs={runs}
        selectedRunId={selectedRunId}
        baseRunId={urlBaseRunId}
        onChangeBaseRun={(nextBase) =>
          navigate(
            {
              page: "migrations",
              ...(selectedRunId ? { runId: selectedRunId } : {}),
              ...(nextBase ? { base: nextBase } : {}),
              ...(filter !== "all" ? { tier: filter } : {}),
              ...(sortBy !== "popularity" ? { sort: sortBy } : {}),
              hash: "diff",
            },
            { replace: true },
          )
        }
        onSetHash={setHash}
        linkProps={linkProps}
        shareUrl={buildAppUrl({
          page: "migrations",
          ...(selectedRunId ? { runId: selectedRunId } : {}),
          ...(diff?.baseRun.id
            ? { base: diff.baseRun.id }
            : urlBaseRunId
              ? { base: urlBaseRunId }
              : {}),
          hash: "diff",
        })}
      />

      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title">
              Migration matrix
            </h3>
            <div className="card-sub">
              Ranked by 30-day npm downloads (60% core + 40% generator CLI). Hover{" "}
              <code className="mono">?</code> for stage details.
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <select
              aria-label="Sort frameworks"
              value={sortBy}
              onChange={(e) => {
                const nextSort = parseMatrixSort(e.target.value);
                navigate(
                  {
                    page: "migrations",
                    ...(urlRunId ? { runId: urlRunId } : {}),
                    ...(urlBaseRunId ? { base: urlBaseRunId } : {}),
                    ...(filter !== "all" ? { tier: filter } : {}),
                    ...(nextSort !== "popularity" ? { sort: nextSort } : {}),
                    hash: route.hash,
                  },
                  { replace: true },
                );
              }}
              style={{ width: "auto" }}
            >
              <option value="popularity">Sort: npm rank</option>
              <option value="generator">Sort: Generator DLs</option>
              <option value="core">Sort: Core DLs</option>
              <option value="status">Sort: Status</option>
            </select>
            {runs.length > 0 && (
              <select
                value={selectedRunId}
                onChange={(e) => {
                  navigate(
                    {
                      page: "migrations",
                      runId: e.target.value || undefined,
                      ...(filter !== "all" ? { tier: filter } : {}),
                      ...(sortBy !== "popularity" ? { sort: sortBy } : {}),
                      hash: route.hash,
                    },
                    { replace: true },
                  );
                }}
                style={{ width: 270 }}
              >
                {runs.map((r) => (
                  <option key={r.id} value={r.id}>
                    cf {r.cfVersion} · {r.passed}/{r.totalFrameworks} pass · {r.id}
                  </option>
                ))}
              </select>
            )}
            {popularityMeta && (
              <span
                className="chip mono"
                title={`Fetched ${popularityMeta.fetchedAt} (${popularityMeta.rankedCount}/${popularityMeta.totalCount} npm-ranked)`}
              >
                npm 30d · {popularityMeta.source === "live-npm" ? "live" : "snapshot"}
              </span>
            )}
            {onRefreshPopularity && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleRefreshPopularity}
                disabled={refreshingPop}
              >
                {refreshingPop ? "Refreshing…" : "Refresh npm"}
              </button>
            )}
            <ShareLinkButton url={shareUrl} label="Copy link" />
          </div>
        </div>

        <div className="filter-bar">
          {filterOptions.map((opt) => (
            <button
              key={opt.key}
              type="button"
              className={`filter-btn ${filter === opt.key ? "active" : ""}`}
              onClick={() => {
                navigate(
                  {
                    page: "migrations",
                    ...(urlRunId ? { runId: urlRunId } : {}),
                    ...(urlBaseRunId ? { base: urlBaseRunId } : {}),
                    ...(opt.key !== "all" ? { tier: opt.key } : {}),
                    ...(sortBy !== "popularity" ? { sort: sortBy } : {}),
                    hash: "",
                  },
                  { replace: true },
                );
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Framework</th>
              <th>
                <InfoTooltip
                  label="npm rank"
                  title="30-day npm popularity (T1–T5)"
                  description="0–100 score from 60% core package downloads + 40% generator CLI downloads (devDep CLIs discounted 25×). Composite stacks like T3 use weighted dependency share. Non-npm targets and fixtures are unranked."
                />
              </th>
              <th>Mode</th>
              <th>Version</th>
              {STAGES.map((st) => (
                <th key={st.key} style={{ textAlign: "center" }}>
                  <InfoTooltip
                    label={st.label}
                    title={st.title}
                    command={st.command}
                    description={st.description}
                    outcomes={st.outcomes}
                  />
                </th>
              ))}
              <th>
                <InfoTooltip
                  label="Status"
                  title="Overall result"
                  description="Combined outcome across the 7 stages and static config audit."
                  outcomes={{
                    pass: "All executed stages and required audit checks passed.",
                    fail: "Generate, Migrate, Build, or Deploy Dry-Run failed.",
                    skip: "Not run in this sweep; Partial means build passed but Aud/Chk/Smk failed.",
                  }}
                />
              </th>
              <th>
                <InfoTooltip
                  label="Runs"
                  title="Container attempts"
                  description="Failing or partial targets rerun at least once in a fresh container after a 15s cooldown."
                  outcomes={{
                    pass: "Passed on attempt 1 (or recovered on retry).",
                    fail: "Failed across all attempts.",
                  }}
                />
              </th>
              <th>Bundle</th>
              <th>TTFB</th>
              <th>
                <InfoTooltip
                  label="Failure"
                  title="Failure reason"
                  description="Root cause category across generator errors, unsupported frameworks, build errors, startup checks, and smoke failures."
                />
              </th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {visibleFrameworks.map((fw) => {
              const res = resultsById.get(fw.id);
              const stageMap = new Map(
                (res?.stages ?? []).map((s) => [s.stage, s]),
              );
              const detailRoute: AppRoute = {
                page: "migration-framework",
                frameworkId: fw.id,
                ...(urlRunId
                  ? { runId: urlRunId }
                  : selectedRunId
                    ? { runId: selectedRunId }
                    : {}),
                hash: "",
              };
              const detailLink = linkProps(detailRoute);
              const pop = fw.popularity;

              return (
                <tr
                  key={fw.id}
                  className="clickable"
                  onClick={() => navigate(detailRoute)}
                >
                  <td>
                    <strong>{fw.name}</strong>
                    <div className="card-sub mono">{fw.generatorPackage}</div>
                  </td>
                  <td className="mono" style={{ whiteSpace: "nowrap" }}>
                    {pop?.npmRank != null && pop.popularityScore != null ? (
                      <>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <strong>#{pop.npmRank}</strong>
                          <span
                            className="chip"
                            title={
                              fw.cfRegistryStatus
                                ? `cf registry: ${fw.cfRegistryStatus}${pop.note ? ` · ${pop.note}` : ""}`
                                : pop.note
                            }
                          >
                            {pop.tier} · {pop.popularityScore.toFixed(1)}
                          </span>
                        </div>
                        <div className="card-sub mono" style={{ fontSize: 10.5 }}>
                          Gen {formatCompactDownloads(pop.effectiveGeneratorDownloads30d ?? 0)}
                          {pop.generatorIsDevDep ? "*" : ""} ·{" "}
                          {pop.method === "weighted-dependencies" ? "Attr" : "Core"}{" "}
                          {formatCompactDownloads(pop.coreDownloads30d ?? 0)}
                        </div>
                      </>
                    ) : pop?.method === "non-npm" ? (
                      <span className="chip" title={pop.note}>
                        Non-npm (Go)
                      </span>
                    ) : (
                      <span className="chip" title={pop?.note}>
                        Fixture
                      </span>
                    )}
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
                          <span
                            className="stage-dot empty"
                            title={`${st.label}: not run`}
                          />
                        </td>
                      );
                    }
                    return (
                      <td key={st.key} style={{ textAlign: "center" }}>
                        <span
                          className={`stage-dot ${s.status}`}
                          title={`${st.label} (${s.status}): ${s.summary}`}
                        />
                      </td>
                    );
                  })}
                  <td>
                    {res ? (
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span className={`status-text ${res.status}`}>{res.status}</span>
                        {(() => {
                          const delta = deltaById.get(fw.id);
                          if (!delta) return null;
                          if (delta.change === "improved") {
                            return <span className="pill pass">↑ improved</span>;
                          }
                          if (delta.change === "regressed") {
                            return <span className="pill fail">↓ regressed</span>;
                          }
                          if (delta.change === "stage_improved") {
                            return (
                              <span className="pill info" title={`${delta.basePassedStages}/7 -> ${delta.headPassedStages}/7 stages`}>
                                stage ↑
                              </span>
                            );
                          }
                          if (delta.change === "stage_regressed") {
                            return (
                              <span className="pill partial" title={`${delta.basePassedStages}/7 -> ${delta.headPassedStages}/7 stages`}>
                                stage ↓
                              </span>
                            );
                          }
                          return null;
                        })()}
                      </div>
                    ) : (
                      <span className="status-text skip">not run</span>
                    )}
                  </td>
                  <td className="mono" style={{ fontSize: 11.5 }}>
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
                  <td className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    {res && res.failureClass !== "none" ? res.failureClass : "—"}
                  </td>
                  <td
                    className="mono"
                    style={{ fontSize: 11, whiteSpace: "nowrap" }}
                  >
                    <a
                      href={detailLink.href}
                      onClick={(e) => {
                        e.stopPropagation();
                        detailLink.onClick(e);
                      }}
                      style={{ color: "var(--accent)", textDecoration: "none" }}
                    >
                      Details →
                    </a>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
    </>
  );
}
