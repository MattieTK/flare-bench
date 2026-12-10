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
    title: "Stage 1 · Framework Project Generation",
    command: "npx create-<framework>@latest ... (+ npm install)",
    description:
      "Scaffolds a fresh project inside an isolated container using the framework's latest upstream CLI generator and installs its packages before baseline git commit.",
    outcomes: {
      pass: "Upstream CLI created the project directory and installed dependencies cleanly (exit 0).",
      fail: "Upstream CLI generator or initial npm install crashed, exited non-zero, or timed out (no later stages run).",
    },
  },
  {
    key: "migrate",
    label: "Mig",
    title: "Stage 2 · cf CLI Autoconfig or Wrangler Migrate",
    command: "cf init .   (or: cf migrate --force)",
    description:
      "Runs `cf init .` on framework projects to wire adapters/plugins and `cloudflare.config.ts`, or `cf migrate --force` on existing Wrangler apps. Skips cleanly if the upstream generator natively ships `cloudflare.config.ts`.",
    outcomes: {
      pass: "cf CLI configured the project for Workers (or verified native `cloudflare.config.ts`).",
      fail: "`cf` rejected the framework as unsupported yet, failed detection, or exited non-zero.",
    },
  },
  {
    key: "audit",
    label: "Aud",
    title: "Stage 3 · Transfer Completeness Audit",
    command: "flare-bench static audit (package.json, cloudflare.config.ts, adapter)",
    description:
      "Verifies `cloudflare.config.ts` presence, valid compatibilityDate, ESM `\"type\": \"module\"`, `cf` scripts, `.gitignore`, expected framework Cloudflare adapter, zero unresolved TODO markers, and no conflicting non-Cloudflare adapters.",
    outcomes: {
      pass: "All required static transfer checks passed.",
      fail: "One or more required config, module-type, or adapter checks failed (counts toward Partial unless critical build fails).",
    },
  },
  {
    key: "build",
    label: "Bld",
    title: "Stage 4 · Production Build & Output v1",
    command: "cf build",
    description:
      "Compiles the migrated app into Cloudflare Build Output Specification v1 (`.cloudflare/output/v1/config.json`), measuring gzip bundle size and static asset weight.",
    outcomes: {
      pass: "`cf build` exited 0 and emitted valid Build Output v1 manifests and bundles.",
      fail: "Framework or bundler failed to compile or did not emit `.cloudflare/output/v1/config.json`.",
    },
  },
  {
    key: "deploy_dry_run",
    label: "Dry",
    title: "Stage 5 · Offline Deploy Dry-Run",
    command: "cf deploy --prebuilt --dry-run",
    description:
      "Validates the built Worker bundle, asset directory, bindings, Durable Object exports, and compatibility flags offline without hitting Cloudflare production APIs.",
    outcomes: {
      pass: "Worker bundle and deployment manifest passed offline preflight checks.",
      fail: "`cf deploy --dry-run` rejected the bundle, config, or Worker entrypoint.",
      skip: "Build stage failed, so offline deploy validation could not run.",
    },
  },
  {
    key: "workers_check",
    label: "Chk",
    title: "Stage 6 · Worker Startup CPU Profile",
    command: "cf workers check --prebuilt",
    description:
      "Boots the compiled Worker bundle in `workerd` V8 isolate profiler to verify top-level initialization succeeds within startup CPU budgets.",
    outcomes: {
      pass: "Worker isolate initialized cleanly and reported `activeTimeMs` startup profile.",
      fail: "Isolate crashed on boot (top-level error / incompatible Node API) or exceeded startup limits.",
      skip: "Assets-only static build (`bundleRawBytes == 0`, no server Worker JS) or earlier `build` failed.",
    },
  },
  {
    key: "smoke_test",
    label: "Smk",
    title: "Stage 7 · Live `cf dev` Runtime Smoke Test",
    command: "cf dev --port <port> + HTTP GET checks",
    description:
      "Starts `cf dev` against the migrated app, waits for HTTP readiness, fetches each configured smoke route, verifies HTTP 200 status and expected body markers, and measures average TTFB.",
    outcomes: {
      pass: "Local `workerd` served HTTP 200 and expected markers on all smoke routes.",
      fail: "`cf dev` crashed, timed out waiting to listen, or returned 5xx / empty / wrong content.",
      skip: "Build stage failed, so live dev runtime smoke could not run.",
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
              <h3 className="card-title">Framework Not Found</h3>
              <div className="card-sub mono">
                Unknown framework ID: {selectedFrameworkId}
              </div>
            </div>
            <a className="btn btn-sm" {...linkProps(backRoute)}>
              ← Back to Matrix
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
              Direction 2 · Framework Generator &amp;{" "}
              <code className="inline-code">cf</code> Migration Matrix
            </h3>
            <div className="card-sub">
              Sorted by 30-day npm downloads (60% core/weighted deps + 40% greenfield generator CLI). Hover{" "}
              <code className="mono">?</code> for methodology &amp; stage criteria.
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
              <option value="popularity">Sort: npm Popularity</option>
              <option value="generator">Sort: Generator 30d DLs</option>
              <option value="core">Sort: Core / Attr 30d DLs</option>
              <option value="status">Sort: Migration Status</option>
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
                style={{ width: 290 }}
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
                {refreshingPop ? "Refreshing npm..." : "Refresh npm"}
              </button>
            )}
            <ShareLinkButton url={shareUrl} label="Share View" />
          </div>
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 }}>
          {filterOptions.map((opt) => (
            <button
              key={opt.key}
              type="button"
              className={`btn btn-sm ${filter === opt.key ? "btn-primary" : ""}`}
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
                  label="npm Rank & Score"
                  title="30-Day npm Downloads Popularity Scale (T1–T5)"
                  description="Pure npm popularity score (0–100): 60% Core Runtime 30d downloads + 40% Greenfield Generator 30d downloads (devDependency CLIs discounted 25× for CI installs). Composite stacks like Create T3 App use generator downloads + proportional weighted dependency share vs `create-next-app` (`next`, `@trpc/server`, `@t3-oss/env-nextjs`, `tailwindcss`). Non-npm (`hugo`) and fixtures are unranked."
                />
              </th>
              <th>Mode</th>
              <th>Gen / FW Ver</th>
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
                  title="Overall Matrix Status"
                  description="Combined outcome across the 7 stages and static transfer audit."
                  outcomes={{
                    pass: "All executed stages and required transfer audit checks passed.",
                    fail: "A critical pipeline stage failed (Generate, Migrate, Build, or Deploy Dry-Run).",
                    skip: "Not yet executed in this sweep; Partial means build succeeded but Aud/Chk/Smk failed.",
                  }}
                />
              </th>
              <th>
                <InfoTooltip
                  label="Attempts"
                  title="Container Execution Attempts"
                  description="Failing or partial frameworks automatically rerun at least once inside a fresh isolated Container Durable Object after a 15s cooldown."
                  outcomes={{
                    pass: "Passed cleanly on attempt 1 (or recovered on rerun as `2 · recovered`).",
                    fail: "Failed across all attempted container runs (reproduced deterministically).",
                  }}
                />
              </th>
              <th>Bundle</th>
              <th>Smoke TTFB</th>
              <th>
                <InfoTooltip
                  label="Failure Class"
                  title="Normalized Failure Classification"
                  description="Categorizes root causes across generator bugs, unsupported frameworks (`cf does not support ... yet`), install/detection failures, bundler errors, startup checks, and live smoke errors."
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
                          <span className="card-sub">—</span>
                        </td>
                      );
                    }
                    return (
                      <td key={st.key} style={{ textAlign: "center" }}>
                        <span className={`pill ${s.status}`} title={s.summary}>
                          {s.status}
                        </span>
                      </td>
                    );
                  })}
                  <td>
                    {res ? (
                      <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                        <span className={`pill ${res.status}`}>{res.status}</span>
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
                      Inspect →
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
