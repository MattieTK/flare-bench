import type {
  FrameworkMigrationDelta,
  MigrationRunDiff,
  MigrationRunSummary,
} from "@flare-bench/core";
import type { RouterControls } from "../hooks/useRouter.ts";
import { buildAppUrl, type AppRoute } from "../utils/router.ts";
import { SectionHashAnchor, ShareLinkButton } from "./ShareButton.tsx";

interface MigrationDiffCardProps {
  diff: MigrationRunDiff | null;
  loading?: boolean;
  runs: MigrationRunSummary[];
  selectedRunId: string;
  baseRunId?: string;
  onChangeBaseRun: (baseRunId?: string) => void;
  onSetHash: RouterControls["setHash"];
  linkProps: RouterControls["linkProps"];
  shareUrl: string;
}

function formatRunLabel(r: MigrationRunSummary): string {
  const dateStr = r.startedAt.slice(0, 10);
  return `cf ${r.cfVersion} · ${r.passed}/${r.totalFrameworks} · ${dateStr} · ${r.id}`;
}

function deltaPillClass(change: FrameworkMigrationDelta["change"]): string {
  switch (change) {
    case "improved":
    case "added":
      return "pass";
    case "regressed":
    case "removed":
      return "fail";
    case "stage_improved":
      return "info";
    case "stage_regressed":
      return "partial";
    default:
      return "orange";
  }
}

function deltaLabel(d: FrameworkMigrationDelta): string {
  switch (d.change) {
    case "improved":
      return `↑ ${d.baseStatus} → ${d.headStatus}`;
    case "regressed":
      return `↓ ${d.baseStatus} → ${d.headStatus}`;
    case "stage_improved":
      return `stage ↑ ${d.basePassedStages}/7 → ${d.headPassedStages}/7`;
    case "stage_regressed":
      return `stage ↓ ${d.basePassedStages}/7 → ${d.headPassedStages}/7`;
    case "added":
      return `+ added (${d.headStatus})`;
    case "removed":
      return `- removed`;
    default:
      return `${d.baseGeneratorVersion ?? "?"} → ${d.headGeneratorVersion ?? "?"}`;
  }
}

export function MigrationDiffCard({
  diff,
  loading = false,
  runs,
  selectedRunId,
  baseRunId,
  onChangeBaseRun,
  onSetHash,
  linkProps,
  shareUrl,
}: MigrationDiffCardProps) {
  const comparableRuns = runs.filter(
    (r) => r.status === "completed" && r.id !== selectedRunId,
  );

  const notableDeltas = diff
    ? diff.deltas.filter(
        (d) =>
          d.change === "improved" ||
          d.change === "regressed" ||
          d.change === "stage_improved" ||
          d.change === "stage_regressed" ||
          d.change === "added" ||
          d.change === "removed" ||
          d.generatorVersionChanged,
      )
    : [];

  return (
    <div className="card" id="diff">
      <div className="card-header" style={{ flexWrap: "wrap" }}>
        <div>
          <h3 className="card-title">
            Run diff
            <SectionHashAnchor
              hash="diff"
              title="Copy link to run diff"
              onSetHash={onSetHash}
            />
          </h3>
          <div className="card-sub">
            Separates <code className="mono">cf</code> changes from upstream generator updates
          </div>
        </div>

        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span className="card-sub mono">vs</span>
          <select
            aria-label="Baseline comparison run"
            value={baseRunId ?? ""}
            onChange={(e) => onChangeBaseRun(e.target.value || undefined)}
            style={{ width: 280 }}
          >
            <option value="">
              Auto (previous cf release or sweep)
            </option>
            {comparableRuns.map((r) => (
              <option key={r.id} value={r.id}>
                {formatRunLabel(r)}
              </option>
            ))}
          </select>
          <ShareLinkButton url={shareUrl} label="Copy link" />
        </div>
      </div>

      {loading && !diff ? (
        <div className="empty-box">Computing diff…</div>
      ) : !diff ? (
        <div className="empty-box">
          Need at least two completed sweeps to diff.
        </div>
      ) : (
        <>
          <div className="grid-4" style={{ marginBottom: 14 }}>
            <div style={{ background: "var(--bg-surface)", border: "1px solid var(--border)", padding: 12, borderRadius: 6 }}>
              <div className="kpi-label">cf version</div>
              <div className="mono" style={{ fontSize: 14, fontWeight: 600, marginTop: 4 }}>
                {diff.baseRun.cfVersion} → {diff.headRun.cfVersion}
              </div>
              <div style={{ marginTop: 6 }}>
                <span className={`pill ${diff.cfVersionChanged ? "info" : "orange"}`}>
                  {diff.cfVersionChanged
                    ? "New cf release"
                    : diff.generatorChangedCount > 0
                      ? "Same cf · generator drift"
                      : "Same cf"}
                </span>
              </div>
            </div>

            <div style={{ background: "var(--bg-surface)", border: "1px solid var(--border)", padding: 12, borderRadius: 6 }}>
              <div className="kpi-label">Weighted score</div>
              <div className="mono" style={{ fontSize: 20, fontWeight: 600, marginTop: 4 }}>
                {diff.headRun.score.toFixed(1)}{" "}
                <span
                  style={{
                    fontSize: 13,
                    color:
                      diff.scoreDelta > 0
                        ? "var(--emerald)"
                        : diff.scoreDelta < 0
                          ? "var(--rose)"
                          : "var(--text-muted)",
                  }}
                >
                  ({diff.scoreDelta >= 0 ? "+" : ""}
                  {diff.scoreDelta.toFixed(1)})
                </span>
              </div>
              <div className="card-sub mono" style={{ marginTop: 4 }}>
                base {diff.baseRun.score.toFixed(1)}
              </div>
            </div>

            <div style={{ background: "var(--bg-surface)", border: "1px solid var(--border)", padding: 12, borderRadius: 6 }}>
              <div className="kpi-label">Passing</div>
              <div className="mono" style={{ fontSize: 20, fontWeight: 600, marginTop: 4 }}>
                {diff.headRun.passed}/{diff.headRun.totalFrameworks}{" "}
                <span
                  style={{
                    fontSize: 13,
                    color:
                      diff.functionalDelta > 0
                        ? "var(--emerald)"
                        : diff.functionalDelta < 0
                          ? "var(--rose)"
                          : "var(--text-muted)",
                  }}
                >
                  ({diff.functionalDelta >= 0 ? "+" : ""}
                  {diff.functionalDelta})
                </span>
              </div>
              <div className="card-sub mono" style={{ marginTop: 4 }}>
                base {diff.baseRun.passed}/{diff.baseRun.totalFrameworks}
              </div>
            </div>

            <div style={{ background: "var(--bg-surface)", border: "1px solid var(--border)", padding: 12, borderRadius: 6 }}>
              <div className="kpi-label">Changes</div>
              <div
                className="mono"
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 6,
                  marginTop: 6,
                  fontSize: 11,
                }}
              >
                <span className="pill pass">{diff.improvedCount} improved</span>
                <span className="pill fail">{diff.regressedCount} regressed</span>
                <span className="pill info">{diff.stageImprovedCount} stage ↑</span>
                {diff.stageRegressedCount > 0 && (
                  <span className="pill partial">{diff.stageRegressedCount} stage ↓</span>
                )}
                <span className="chip">{diff.generatorChangedCount} gen bumped</span>
              </div>
            </div>
          </div>

          {notableDeltas.length === 0 ? (
            <div className="card-sub mono">
              No changes between <code className="inline-code">{diff.baseRun.id}</code> and{" "}
              <code className="inline-code">{diff.headRun.id}</code>.
            </div>
          ) : (
            <div className="diff-pill-list">
              {notableDeltas.map((d) => {
                const targetRoute: AppRoute = {
                  page: "migration-framework",
                  frameworkId: d.frameworkId,
                  runId: diff.headRun.id,
                  hash: d.headFailedStage
                    ? `terminal/${d.headFailedStage}`
                    : "stages",
                };
                const lp = linkProps(targetRoute);
                return (
                  <a
                    key={d.frameworkId}
                    href={buildAppUrl(targetRoute)}
                    onClick={lp.onClick}
                    className="diff-delta-link"
                    title={
                      d.generatorVersionChanged
                        ? `Generator version changed: ${d.baseGeneratorVersion} -> ${d.headGeneratorVersion}`
                        : `${d.frameworkName}: ${deltaLabel(d)}`
                    }
                  >
                    <span className="mono" style={{ fontWeight: 600 }}>
                      {d.frameworkName}
                    </span>
                    <span className={`pill ${deltaPillClass(d.change)}`}>
                      {deltaLabel(d)}
                    </span>
                    {d.change !== "unchanged" && d.generatorVersionChanged && (
                      <span className="chip">
                        gen {d.baseGeneratorVersion}→{d.headGeneratorVersion}
                      </span>
                    )}
                  </a>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
