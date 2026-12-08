import { useEffect, useMemo, useState } from "react";
import type {
  AudienceTier,
  FrameworkMigrationSpec,
  MigrationRunSummary,
  MigrationStageName,
} from "@flare-bench/core";
import { api } from "../api.ts";
import { InfoTooltip, type TooltipOutcomes } from "./InfoTooltip.tsx";
import { MigrationFrameworkDetail } from "./MigrationFrameworkDetail.tsx";

type MatrixFilter = "all" | AudienceTier | "cf-registry";

interface MigrationMatrixProps {
  frameworks: FrameworkMigrationSpec[];
  runs: MigrationRunSummary[];
  latestRun: MigrationRunSummary | null;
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
  runs,
  latestRun,
}: MigrationMatrixProps) {
  const [selectedRunId, setSelectedRunId] = useState<string>(
    latestRun?.id ?? runs[0]?.id ?? "",
  );
  const [runDetail, setRunDetail] = useState<MigrationRunSummary | null>(
    latestRun,
  );
  const [selectedFrameworkId, setSelectedFrameworkId] = useState<string | null>(
    null,
  );
  const [filter, setFilter] = useState<MatrixFilter>("all");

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
      })
      .catch(() => {
        if (active) setRunDetail(latestRun);
      });
    return () => {
      active = false;
    };
  }, [selectedRunId, latestRun]);

  const resultsById = new Map(
    (runDetail?.results ?? []).map((r) => [r.frameworkId, r]),
  );

  const visibleFrameworks = useMemo(() => {
    if (filter === "all") return frameworks;
    if (filter === "cf-registry") {
      return frameworks.filter(
        (f) => f.cfRegistryStatus !== undefined && f.cfRegistryStatus !== "unregistered",
      );
    }
    return frameworks.filter((f) => f.audienceTier === filter);
  }, [frameworks, filter]);

  const selectedSpec = selectedFrameworkId
    ? frameworks.find((f) => f.id === selectedFrameworkId) ?? null
    : null;

  if (selectedSpec) {
    const navList = visibleFrameworks.some((f) => f.id === selectedSpec.id)
      ? visibleFrameworks
      : frameworks;
    const selectedIndex = navList.findIndex((f) => f.id === selectedSpec.id);
    const selectSibling = (delta: -1 | 1) => {
      if (navList.length === 0) return;
      const nextIndex = (selectedIndex + delta + navList.length) % navList.length;
      setSelectedFrameworkId(navList[nextIndex].id);
    };

    return (
      <MigrationFrameworkDetail
        spec={selectedSpec}
        result={resultsById.get(selectedSpec.id)}
        run={runDetail}
        onBack={() => setSelectedFrameworkId(null)}
        onSelectSibling={selectSibling}
      />
    );
  }

  const filterOptions: Array<{ key: MatrixFilter; label: string }> = [
    { key: "all", label: `All (${frameworks.length})` },
    { key: "T1", label: `T1 (${frameworks.filter((f) => f.audienceTier === "T1").length})` },
    { key: "T2", label: `T2 (${frameworks.filter((f) => f.audienceTier === "T2").length})` },
    { key: "T3", label: `T3 (${frameworks.filter((f) => f.audienceTier === "T3").length})` },
    { key: "T4", label: `T4 (${frameworks.filter((f) => f.audienceTier === "T4").length})` },
    { key: "T5", label: `T5 (${frameworks.filter((f) => f.audienceTier === "T5").length})` },
    {
      key: "cf-registry",
      label: `In cf registry (${frameworks.filter((f) => f.cfRegistryStatus !== undefined && f.cfRegistryStatus !== "unregistered").length})`,
    },
  ];

  return (
    <div className="card">
      <div className="card-header">
        <div>
          <h3 className="card-title">
            Direction 2 · Framework Generator &amp; <code className="inline-code">cf</code> Migration Matrix
          </h3>
          <div className="card-sub">
            Click any framework row to open full stage terminal output, recorded Container DO logs, transfer audit &amp; R2 artifacts. Hover any{" "}
            <code className="mono">?</code> badge for stage criteria.
          </div>
        </div>
        {runs.length > 0 && (
          <select
            value={selectedRunId}
            onChange={(e) => setSelectedRunId(e.target.value)}
            style={{ width: 310 }}
          >
            {runs.map((r) => (
              <option key={r.id} value={r.id}>
                cf {r.cfVersion} · {r.passed}/{r.totalFrameworks} pass · {r.id}
              </option>
            ))}
          </select>
        )}
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 }}>
        {filterOptions.map((opt) => (
          <button
            key={opt.key}
            type="button"
            className={`btn btn-sm ${filter === opt.key ? "btn-primary" : ""}`}
            onClick={() => setFilter(opt.key)}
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
                  label="Tier"
                  title="Framework Audience Scale (T1–T5)"
                  description="0–100 Audience Index combining 50% core framework 30d npm downloads, 30% greenfield generator CLI downloads, and 20% GitHub stars. T1 (80+ Ubiquitous) · T2 (65–79.9 Mainstream) · T3 (50–64.9 Specialist) · T4 (35–49.9 Challenger) · T5 (<35 Emerging)."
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
              return (
                <tr
                  key={fw.id}
                  className="clickable"
                  onClick={() => setSelectedFrameworkId(fw.id)}
                >
                  <td>
                    <strong>{fw.name}</strong>
                    <div className="card-sub mono">{fw.generatorPackage}</div>
                  </td>
                  <td className="mono" style={{ whiteSpace: "nowrap" }}>
                    {fw.audienceTier ? (
                      <span
                        className="chip"
                        title={
                          fw.cfRegistryStatus
                            ? `cf registry: ${fw.cfRegistryStatus}`
                            : undefined
                        }
                      >
                        {fw.audienceTier}
                        {fw.audienceScore !== undefined
                          ? ` · ${fw.audienceScore.toFixed(1)}`
                          : ""}
                      </span>
                    ) : (
                      <span className="chip">fixture</span>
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
                  <td className="mono" style={{ fontSize: 11, color: "var(--accent)" }}>
                    Inspect →
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
