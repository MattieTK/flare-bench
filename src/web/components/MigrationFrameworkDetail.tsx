import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FailureClassification,
  FrameworkMigrationSpec,
  MigrationFrameworkResult,
  MigrationRunSummary,
  MigrationStageName,
} from "@flare-bench/core";
import { api, type MigrationFrameworkLogsResponse } from "../api.ts";
import {
  useScrollToElement,
  type RouterLinkProps,
} from "../hooks/useRouter.ts";
import {
  MIGRATION_STAGES,
  buildMigrationDetailHash,
  parseMigrationDetailHash,
  type MigrationDetailTab,
} from "../utils/router.ts";
import { cleanTerminalOutput } from "../utils/terminal.ts";
import { SectionHashAnchor, ShareLinkButton } from "./ShareButton.tsx";

interface MigrationFrameworkDetailProps {
  spec: FrameworkMigrationSpec;
  result?: MigrationFrameworkResult;
  run: MigrationRunSummary | null;
  routeHash: string;
  externalHashSeq: number;
  onSetHash: (hash: string, opts?: { replace?: boolean }) => void;
  backLinkProps: RouterLinkProps;
  prevLinkProps?: RouterLinkProps;
  nextLinkProps?: RouterLinkProps;
}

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

function openStagesToRecord(
  openStages: MigrationStageName[],
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const s of openStages) {
    out[s] = true;
  }
  return out;
}

function recordToOpenStages(
  expanded: Record<string, boolean>,
): MigrationStageName[] {
  return MIGRATION_STAGES.filter((s) => Boolean(expanded[s]));
}

export function MigrationFrameworkDetail({
  spec,
  result,
  run,
  routeHash,
  externalHashSeq,
  onSetHash,
  backLinkProps,
  prevLinkProps,
  nextLinkProps,
}: MigrationFrameworkDetailProps) {
  const initialHash = useMemo(
    () => parseMigrationDetailHash(routeHash),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [tab, setTab] = useState<MigrationDetailTab>(initialHash.tab);
  const [rawAnsi, setRawAnsi] = useState(false);
  const [copied, setCopied] = useState(false);
  const [stageFilter, setStageFilter] = useState<MigrationStageName | "all">(
    initialHash.stageFilter,
  );
  const [expandedStages, setExpandedStages] = useState<Record<string, boolean>>(
    () => {
      if (initialHash.hasExplicitStages) {
        return openStagesToRecord(initialHash.openStages);
      }
      const initial: Record<string, boolean> = {};
      for (const st of result?.stages ?? []) {
        if (st.status === "fail") initial[st.stage] = true;
      }
      return initial;
    },
  );
  const [logsResp, setLogsResp] =
    useState<MigrationFrameworkLogsResponse | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [selectedAttempt, setSelectedAttempt] = useState<number>(
    initialHash.attempt ?? result?.attempts ?? 1,
  );
  const [artifactKey, setArtifactKey] = useState<string | null>(null);
  const [artifactTarget, setArtifactTarget] = useState<
    "canonical" | number | undefined
  >(initialHash.artifactTarget);
  const [artifactBody, setArtifactBody] = useState<string | null>(null);
  const [artifactError, setArtifactError] = useState<string | null>(null);

  const routeHashRef = useRef(routeHash);
  routeHashRef.current = routeHash;

  const parsedCurrentHash = useMemo(
    () => parseMigrationDetailHash(routeHash),
    [routeHash],
  );

  // Sync when spec/result changes, respecting explicit hash state
  useEffect(() => {
    const parsed = parseMigrationDetailHash(routeHashRef.current);
    setTab(parsed.tab);
    setStageFilter(parsed.stageFilter);
    setArtifactTarget(parsed.artifactTarget);
    setArtifactKey(null);
    setArtifactBody(null);
    setArtifactError(null);

    if (parsed.hasExplicitStages) {
      setExpandedStages(openStagesToRecord(parsed.openStages));
    } else {
      const initial: Record<string, boolean> = {};
      for (const st of result?.stages ?? []) {
        if (st.status === "fail") initial[st.stage] = true;
      }
      setExpandedStages(initial);
    }

    setSelectedAttempt(parsed.attempt ?? result?.attempts ?? 1);
  }, [spec.id, result?.id, result?.attempts, result?.stages]);

  // Apply external hash navigation (initial deep link, browser back/forward, manual URL edit)
  useEffect(() => {
    if (!externalHashSeq) return;
    const parsed = parseMigrationDetailHash(routeHash);
    setTab(parsed.tab);
    setStageFilter(parsed.stageFilter);
    if (parsed.attempt) {
      setSelectedAttempt(parsed.attempt);
    }
    if (parsed.hasExplicitStages) {
      setExpandedStages(openStagesToRecord(parsed.openStages));
    }
    if (parsed.artifactTarget !== undefined) {
      setArtifactTarget(parsed.artifactTarget);
    }
  }, [externalHashSeq, routeHash]);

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
        const parsed = parseMigrationDetailHash(routeHashRef.current);
        if (parsed.attempt) {
          setSelectedAttempt(parsed.attempt);
        } else if (res.attempts.length > 0) {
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

  const fetchArtifactKey = useCallback(async (key: string) => {
    setArtifactKey(key);
    setArtifactError(null);
    try {
      const txt = await api.getArtifact(key);
      setArtifactBody(txt);
    } catch (err) {
      setArtifactBody(null);
      setArtifactError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // Auto-load R2 JSON artifact when deep-linked via #artifacts/canonical or #artifacts/attempt-<n>
  useEffect(() => {
    if (tab !== "artifacts" || artifactTarget === undefined) return;
    let resolvedKey: string | undefined;
    if (artifactTarget === "canonical") {
      resolvedKey = result?.artifactKey;
    } else {
      resolvedKey =
        logsResp?.attempts.find((a) => a.attempt === artifactTarget)
          ?.artifactKey ?? undefined;
    }
    if (resolvedKey && resolvedKey !== artifactKey) {
      void fetchArtifactKey(resolvedKey);
    }
  }, [tab, artifactTarget, result?.artifactKey, logsResp, artifactKey, fetchArtifactKey]);

  const scrollTarget =
    routeHash === "popularity" ? "popularity" : parsedCurrentHash.scrollTargetId;
  const scrollTrigger =
    externalHashSeq > 0
      ? `${externalHashSeq}:${scrollTarget === "popularity" ? spec.id : result?.id ?? ""}`
      : 0;
  useScrollToElement(scrollTarget, scrollTrigger);

  const selectTab = (nextTab: MigrationDetailTab) => {
    setTab(nextTab);
    onSetHash(
      buildMigrationDetailHash({
        tab: nextTab,
        stageFilter,
        attempt: selectedAttempt,
        openStages: recordToOpenStages(expandedStages),
        artifactTarget,
      }),
      { replace: true },
    );
  };

  const selectStageFilter = (nextFilter: MigrationStageName | "all") => {
    setStageFilter(nextFilter);
    onSetHash(
      buildMigrationDetailHash({
        tab: "terminal",
        stageFilter: nextFilter,
      }),
      { replace: true },
    );
  };

  const selectAttemptTab = (attempt: number) => {
    setSelectedAttempt(attempt);
    onSetHash(
      buildMigrationDetailHash({
        tab: "container",
        attempt,
      }),
      { replace: true },
    );
  };

  const toggleStageAccordion = (stage: MigrationStageName) => {
    const next = {
      ...expandedStages,
      [stage]: !expandedStages[stage],
    };
    setExpandedStages(next);
    onSetHash(
      buildMigrationDetailHash({
        tab: "stages",
        openStages: recordToOpenStages(next),
      }),
      { replace: true },
    );
  };

  const openSingleStage = (stage: MigrationStageName) => {
    setTab("stages");
    setExpandedStages((prev) => ({
      ...prev,
      [stage]: true,
    }));
  };

  const selectArtifact = (key: string, target: "canonical" | number) => {
    setArtifactTarget(target);
    onSetHash(
      buildMigrationDetailHash({
        tab: "artifacts",
        artifactTarget: target,
      }),
      { replace: true },
    );
    void fetchArtifactKey(key);
  };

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

  const failedStageObj =
    result?.stages.find((s) => s.status === "fail") ?? null;
  const failedDiag = failedStageObj
    ? cleanTerminalOutput(
        failedStageObj.stderrSnippet || failedStageObj.stdoutSnippet,
      )
    : "";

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
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <a className="btn btn-sm" {...backLinkProps}>
              ← Back to Matrix
            </a>
            <span className="chip">{spec.category}</span>
            <span className="chip">{spec.migrationMode}</span>
            <span className="chip mono">{spec.generatorPackage}</span>
            {spec.audienceTier && (
              <span className="chip mono">
                {spec.audienceTier}
                {spec.audienceScore !== undefined
                  ? ` · ${spec.audienceScore.toFixed(1)}`
                  : ""}
              </span>
            )}
            {spec.cfRegistryStatus && (
              <span className="chip mono">cf:{spec.cfRegistryStatus}</span>
            )}
          </div>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <ShareLinkButton label="Copy Share Link" />
            {prevLinkProps && (
              <a className="btn btn-sm" {...prevLinkProps}>
                ← Prev Framework
              </a>
            )}
            {nextLinkProps && (
              <a className="btn btn-sm" {...nextLinkProps}>
                Next Framework →
              </a>
            )}
          </div>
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
              Generator command:{" "}
              <code style={{ color: "var(--accent)" }}>
                {spec.generatorCommand}
              </code>
              {spec.installCommand ? ` && ${spec.installCommand}` : ""}
            </div>
            {spec.notes && (
              <div className="card-sub" style={{ marginTop: 4 }}>
                Note: {spec.notes}
              </div>
            )}
          </div>

          {result ? (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <span
                className={`pill ${result.status}`}
                style={{ fontSize: 12, padding: "4px 10px" }}
              >
                {result.status}
              </span>
              <span className="chip mono">cf v{result.cfVersion}</span>
              <span className="chip mono">
                {result.attempts ?? 1} attempt
                {(result.attempts ?? 1) === 1 ? "" : "s"}
                {result.flakyRecovered ? " · recovered" : ""}
              </span>
            </div>
          ) : (
            <span className="pill skip">not run in selected sweep</span>
          )}
        </div>

        {result && result.status !== "pass" && (
          <div
            className={`detail-banner ${result.status}`}
            style={{ marginBottom: 14 }}
          >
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
                  Retried across {result.attempts} isolated Container DO runs
                  (attempt 1: {result.firstAttemptStatus ?? result.status})
                </span>
              )}
            </div>
            <div
              className="card-sub"
              style={{ marginBottom: failedDiag ? 8 : 0 }}
            >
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
            <div
              style={{
                background: "var(--bg-surface)",
                padding: 11,
                borderRadius: 8,
              }}
            >
              <div className="kpi-label">Generator / Framework Ver</div>
              <div
                className="mono"
                style={{ fontSize: 13, fontWeight: 700, marginTop: 4 }}
              >
                {result.frameworkVersion ?? "—"}
              </div>
              <div className="card-sub mono">
                CLI: {result.generatorVersion ?? "—"}
              </div>
            </div>
            <div
              style={{
                background: "var(--bg-surface)",
                padding: 11,
                borderRadius: 8,
              }}
            >
              <div className="kpi-label">Bundle &amp; Assets</div>
              <div
                className="mono"
                style={{ fontSize: 15, fontWeight: 700, marginTop: 4 }}
              >
                {result.bundleGzipBytes > 0
                  ? `${(result.bundleGzipBytes / 1024).toFixed(1)} KB gzip`
                  : "Assets / N/A"}
              </div>
              <div className="card-sub mono">
                Raw {(result.bundleRawBytes / 1024).toFixed(1)} KB · Assets{" "}
                {(result.assetBytes / 1024).toFixed(1)} KB
              </div>
            </div>
            <div
              style={{
                background: "var(--bg-surface)",
                padding: 11,
                borderRadius: 8,
              }}
            >
              <div className="kpi-label">Startup / Smoke TTFB</div>
              <div
                className="mono"
                style={{ fontSize: 15, fontWeight: 700, marginTop: 4 }}
              >
                {result.startupMs > 0 ? `${result.startupMs}ms` : "—"} /{" "}
                {result.smokeTtfbMs > 0 ? `${result.smokeTtfbMs}ms` : "—"}
              </div>
              <div className="card-sub mono">
                Total duration {(result.durationMs / 1000).toFixed(1)}s
              </div>
            </div>
            <div
              style={{
                background: "var(--bg-surface)",
                padding: 11,
                borderRadius: 8,
              }}
            >
              <div className="kpi-label">Git Diff Footprint</div>
              <div
                className="mono"
                style={{ fontSize: 15, fontWeight: 700, marginTop: 4 }}
              >
                {result.gitDiffSummary.totalFilesChanged} files changed
              </div>
              <div className="card-sub mono">
                +{result.gitDiffSummary.added.length} / ~
                {result.gitDiffSummary.modified.length} / -
                {result.gitDiffSummary.deleted.length}
              </div>
            </div>
          </div>
        )}
      </div>

      {spec.popularity && (
        <div className="card" id="popularity">
          <div className="card-header">
            <div>
              <h3 className="card-title">
                npm Popularity &amp; Dependency Attribution
                <SectionHashAnchor
                  hash="popularity"
                  title="Copy direct link to npm popularity breakdown"
                  onSetHash={onSetHash}
                />
              </h3>
              <div className="card-sub">
                {spec.popularity.method === "weighted-dependencies"
                  ? "Composite stack scored by generator CLI downloads + proportional weighted dependency share"
                  : spec.popularity.method === "direct-npm"
                    ? "Scored purely from 30-day npm downloads (60% core runtime + 40% greenfield generator CLI)"
                    : spec.popularity.note}
              </div>
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <span className="chip mono">
                {spec.popularity.source === "live-npm" ? "live npm 30d" : "npm 30d snapshot"}
              </span>
              {spec.popularity.npmRank != null && (
                <span className="pill pass">Rank #{spec.popularity.npmRank}</span>
              )}
            </div>
          </div>

          {spec.popularity.method === "non-npm" ||
          spec.popularity.method === "fixture" ? (
            <div className="detail-banner">
              <strong>Unranked in npm Popularity Index:</strong>{" "}
              <span className="card-sub">{spec.popularity.note}</span>
            </div>
          ) : (
            <>
              <div className="grid-4" style={{ marginBottom: spec.popularity.dependencyBreakdown ? 14 : 0 }}>
                <div style={{ background: "var(--bg-surface)", padding: 11, borderRadius: 8 }}>
                  <div className="kpi-label">Popularity Score</div>
                  <div className="mono" style={{ fontSize: 16, fontWeight: 700, marginTop: 4 }}>
                    {spec.popularity.popularityScore?.toFixed(1) ?? "—"} / 100
                  </div>
                  <div className="card-sub mono">
                    Tier {spec.popularity.tier ?? "—"} · Rank #{spec.popularity.npmRank ?? "—"}
                  </div>
                </div>
                <div style={{ background: "var(--bg-surface)", padding: 11, borderRadius: 8 }}>
                  <div className="kpi-label">Score Breakdown</div>
                  <div className="mono" style={{ fontSize: 14, fontWeight: 700, marginTop: 4 }}>
                    {spec.popularity.coreScore?.toFixed(1) ?? "—"}/60 + {spec.popularity.generatorScore?.toFixed(1) ?? "—"}/40
                  </div>
                  <div className="card-sub mono">
                    60% core + 40% greenfield CLI
                  </div>
                </div>
                <div style={{ background: "var(--bg-surface)", padding: 11, borderRadius: 8 }}>
                  <div className="kpi-label">Generator CLI (40%)</div>
                  <div className="mono" style={{ fontSize: 14, fontWeight: 700, marginTop: 4 }}>
                    {spec.popularity.effectiveGeneratorDownloads30d?.toLocaleString() ?? "—"} /mo
                  </div>
                  <div className="card-sub mono">
                    {spec.popularity.generatorPackage}
                    {spec.popularity.generatorIsDevDep &&
                    spec.popularity.generatorDownloads30d != null
                      ? ` (${spec.popularity.generatorDownloads30d.toLocaleString()} ÷ 25 devDep)`
                      : ""}
                  </div>
                </div>
                <div style={{ background: "var(--bg-surface)", padding: 11, borderRadius: 8 }}>
                  <div className="kpi-label">
                    {spec.popularity.method === "weighted-dependencies"
                      ? "Attributed Core (60%)"
                      : "Core Runtime (60%)"}
                  </div>
                  <div className="mono" style={{ fontSize: 14, fontWeight: 700, marginTop: 4 }}>
                    {spec.popularity.coreDownloads30d?.toLocaleString() ?? "—"} /mo
                  </div>
                  <div className="card-sub mono" title={spec.popularity.corePackage ?? undefined}>
                    {spec.popularity.method === "weighted-dependencies"
                      ? `Share ${((spec.popularity.generatorShareRatio ?? 0) * 100).toFixed(3)}% vs ${spec.popularity.baselineGeneratorPackage}`
                      : spec.popularity.corePackage}
                  </div>
                </div>
              </div>

              {spec.popularity.dependencyBreakdown && (
                <div>
                  <div
                    className="card-sub mono"
                    style={{ marginBottom: 8 }}
                  >
                    Baseline comparison: {spec.popularity.generatorPackage} (
                    {spec.popularity.effectiveGeneratorDownloads30d?.toLocaleString()}/mo) vs{" "}
                    {spec.popularity.baselineGeneratorPackage} (
                    {spec.popularity.baselineGeneratorDownloads30d?.toLocaleString()}/mo) → share{" "}
                    {((spec.popularity.generatorShareRatio ?? 0) * 100).toFixed(3)}%
                  </div>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Stack Dependency</th>
                          <th>Weight</th>
                          <th>Raw 30d npm Downloads</th>
                          <th>Weighted Attributed 30d DLs</th>
                        </tr>
                      </thead>
                      <tbody>
                        {spec.popularity.dependencyBreakdown.map((row) => (
                          <tr key={row.pkg}>
                            <td className="mono">{row.pkg}</td>
                            <td className="mono">{(row.weight * 100).toFixed(0)}%</td>
                            <td className="mono">{row.rawDownloads30d.toLocaleString()}</td>
                            <td className="mono">
                              <strong>{row.attributedDownloads30d.toLocaleString()}</strong>
                            </td>
                          </tr>
                        ))}
                        <tr>
                          <td colSpan={3} className="mono">
                            <strong>Total Attributed Core Footprint</strong>
                          </td>
                          <td className="mono">
                            <strong>{spec.popularity.coreDownloads30d?.toLocaleString()} /mo</strong>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {result && (
        <div className="card" id="detail-tabs">
          <div className="subtab-bar">
            <button
              type="button"
              className={`subtab-btn ${tab === "terminal" ? "active" : ""}`}
              onClick={() => selectTab("terminal")}
            >
              Stage Terminal Output
            </button>
            <button
              type="button"
              className={`subtab-btn ${tab === "container" ? "active" : ""}`}
              onClick={() => selectTab("container")}
            >
              Container DO Logs (
              {logsResp?.attempts.reduce((s, a) => s + a.logs.length, 0) ??
                "…"}
              )
            </button>
            <button
              type="button"
              className={`subtab-btn ${tab === "stages" ? "active" : ""}`}
              onClick={() => selectTab("stages")}
            >
              7-Stage Breakdown ({result.stages.length})
            </button>
            <button
              type="button"
              className={`subtab-btn ${tab === "audit" ? "active" : ""}`}
              onClick={() => selectTab("audit")}
            >
              Transfer Audit &amp; Git Diff ({result.transferAudit.requiredPassed}
              /{result.transferAudit.requiredTotal})
            </button>
            <button
              type="button"
              className={`subtab-btn ${tab === "artifacts" ? "active" : ""}`}
              onClick={() => selectTab("artifacts")}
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
                    onClick={() => selectStageFilter("all")}
                  >
                    All Stages
                  </button>
                  {result.stages.map((st) => (
                    <button
                      key={st.stage}
                      type="button"
                      className={`btn btn-sm ${stageFilter === st.stage ? "btn-primary" : ""}`}
                      onClick={() => selectStageFilter(st.stage)}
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
                {unifiedTerminalText ||
                  "No terminal output was recorded for this run."}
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
                      onClick={() => selectAttemptTab(att.attempt)}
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
                  No Container DO stream events stored for this attempt (locally
                  ingested runs record full stdout/stderr in Stage Terminal Output
                  and R2 JSON Artifacts).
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
                  <div
                    key={st.stage}
                    id={`stage-${st.stage}`}
                    className="stage-accordion"
                  >
                    <div className="stage-accordion-bar">
                      <button
                        type="button"
                        className="stage-accordion-head"
                        aria-expanded={isOpen}
                        onClick={() => toggleStageAccordion(st.stage)}
                      >
                        <div>
                          <strong className="mono">{st.stage}</strong>
                          <span className="card-sub" style={{ marginLeft: 10 }}>
                            {st.summary}
                          </span>
                        </div>
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                          }}
                        >
                          {st.exitCode !== undefined && (
                            <span className="chip mono">
                              exit {st.exitCode}
                            </span>
                          )}
                          <span className="card-sub mono">
                            {st.durationMs}ms
                          </span>
                          <span className={`pill ${st.status}`}>
                            {st.status}
                          </span>
                          <span className="card-sub mono">
                            {isOpen ? "▼" : "▶"}
                          </span>
                        </div>
                      </button>
                      <SectionHashAnchor
                        hash={`stage/${st.stage}`}
                        title={`Copy direct link to ${st.stage} stage`}
                        onActivate={() => openSingleStage(st.stage)}
                        onSetHash={onSetHash}
                      />
                    </div>

                    {isOpen && (
                      <div className="stage-accordion-body">
                        <div
                          className="card-sub mono"
                          style={{ margin: "10px 0 8px" }}
                        >
                          Command: <code>{stageCommandLabel(st.stage, spec)}</code>
                        </div>
                        {cleanedOut && (
                          <>
                            <div className="field-label">stdout</div>
                            <pre
                              className="terminal"
                              style={{ marginBottom: 10, maxHeight: 260 }}
                            >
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
                  Transfer Completeness Audit (
                  {result.transferAudit.requiredPassed}/
                  {result.transferAudit.requiredTotal} required ·{" "}
                  {result.transferAudit.recommendedPassed}/
                  {result.transferAudit.recommendedTotal} recommended)
                </h4>
                <div
                  style={{ display: "flex", flexDirection: "column", gap: 7 }}
                >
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
                  Git Diff Footprint ({result.gitDiffSummary.totalFilesChanged}{" "}
                  files)
                </h4>
                <pre className="terminal" style={{ maxHeight: 260 }}>
                  {[
                    ...result.gitDiffSummary.added.map((f) => `+ ${f}`),
                    ...result.gitDiffSummary.modified.map((f) => `~ ${f}`),
                    ...result.gitDiffSummary.deleted.map((f) => `- ${f}`),
                  ].join("\n") ||
                    "(no file changes recorded before stage stopped)"}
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
                    <h4 style={{ margin: "14px 0 8px" }}>
                      Conflicting Adapters
                    </h4>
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
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 8,
                  marginBottom: 12,
                }}
              >
                {result.artifactKey && (
                  <button
                    type="button"
                    className={`btn btn-sm ${artifactKey === result.artifactKey ? "btn-primary" : ""}`}
                    onClick={() =>
                      selectArtifact(result.artifactKey!, "canonical")
                    }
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
                      onClick={() =>
                        selectArtifact(a.artifactKey!, a.attempt)
                      }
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
                  Click one of the R2 artifact buttons above to fetch the stored
                  JSON snapshot.
                </div>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}
