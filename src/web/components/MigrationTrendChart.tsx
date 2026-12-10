import { useMemo, useState, type ReactNode } from "react";
import type { MigrationHistoryResponse, MigrationTrendPoint } from "@flare-bench/core";
import { SectionHashAnchor } from "./ShareButton.tsx";

interface MigrationTrendChartProps {
  history: MigrationHistoryResponse | null;
  selectedRunId?: string;
  onSelectRun?: (runId: string) => void;
  id?: string;
  hash?: string;
  onSetHash?: (hash: string, opts?: { replace?: boolean }) => void;
  headerAction?: ReactNode;
  compact?: boolean;
}

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const mon = d.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const day = d.getUTCDate();
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${mon} ${day} ${hh}:${mm}`;
}

export function MigrationTrendChart({
  history,
  selectedRunId,
  onSelectRun,
  id = "trend",
  hash = "trend",
  onSetHash,
  headerAction,
  compact = false,
}: MigrationTrendChartProps) {
  const [viewMode, setViewMode] = useState<"all" | "releases">("all");
  const [fullOnly, setFullOnly] = useState(true);
  const [showStageDepth, setShowStageDepth] = useState(false);
  const [hoveredRunId, setHoveredRunId] = useState<string | null>(null);

  const visiblePoints = useMemo<MigrationTrendPoint[]>(() => {
    const raw = history?.points ?? [];
    const base = fullOnly ? raw.filter((p) => p.isFullMatrix) : raw;
    if (viewMode === "all") return base;

    // Keep the latest chronological run for each distinct cfVersion
    const latestByVersion = new Map<string, MigrationTrendPoint>();
    for (const pt of base) {
      latestByVersion.set(pt.cfVersion, pt);
    }
    return [...latestByVersion.values()];
  }, [history, fullOnly, viewMode]);

  const activePoint = useMemo<MigrationTrendPoint | null>(() => {
    if (visiblePoints.length === 0) return null;
    if (hoveredRunId) {
      const hovered = visiblePoints.find((p) => p.runId === hoveredRunId);
      if (hovered) return hovered;
    }
    if (selectedRunId) {
      const selected = visiblePoints.find((p) => p.runId === selectedRunId);
      if (selected) return selected;
    }
    return visiblePoints[visiblePoints.length - 1];
  }, [visiblePoints, hoveredRunId, selectedRunId]);

  const catalogMax = useMemo(() => {
    const maxTotal = visiblePoints.reduce(
      (m, p) => Math.max(m, p.totalFrameworks),
      0,
    );
    return Math.max(history?.catalogSize ?? 0, maxTotal, 1);
  }, [history?.catalogSize, visiblePoints]);

  const svgWidth = 860;
  const svgHeight = compact ? 235 : 270;
  const padLeft = 52;
  const padRight = 54;
  const padTop = 34;
  const padBottom = 42;
  const plotW = svgWidth - padLeft - padRight;
  const plotH = svgHeight - padTop - padBottom;

  const getX = (idx: number, count: number): number => {
    if (count <= 1) return padLeft + plotW / 2;
    return padLeft + (idx / (count - 1)) * plotW;
  };
  const getScoreY = (score: number): number =>
    padTop + plotH - (Math.max(0, Math.min(100, score)) / 100) * plotH;
  const getFuncY = (count: number): number =>
    padTop +
    plotH -
    (Math.max(0, Math.min(catalogMax, count)) / catalogMax) * plotH;

  const scorePath = visiblePoints
    .map(
      (p, i) =>
        `${i === 0 ? "M" : "L"}${getX(i, visiblePoints.length).toFixed(1)},${getScoreY(p.weightedScore).toFixed(1)}`,
    )
    .join(" ");

  const depthPath = visiblePoints
    .map(
      (p, i) =>
        `${i === 0 ? "M" : "L"}${getX(i, visiblePoints.length).toFixed(1)},${getScoreY(p.stageDepthScore).toFixed(1)}`,
    )
    .join(" ");

  const funcPath = visiblePoints
    .map(
      (p, i) =>
        `${i === 0 ? "M" : "L"}${getX(i, visiblePoints.length).toFixed(1)},${getFuncY(p.functionalCount).toFixed(1)}`,
    )
    .join(" ");

  const scoreAreaPath =
    visiblePoints.length > 1
      ? `${scorePath} L${getX(visiblePoints.length - 1, visiblePoints.length).toFixed(1)},${(padTop + plotH).toFixed(1)} L${getX(0, visiblePoints.length).toFixed(1)},${(padTop + plotH).toFixed(1)} Z`
      : "";

  const releaseMarkers = visiblePoints
    .map((pt, idx) => ({ pt, idx }))
    .filter(
      ({ pt, idx }) =>
        idx === 0 || visiblePoints[idx - 1].cfVersion !== pt.cfVersion,
    );

  const rightTicks = [
    0,
    Math.round(catalogMax * 0.25),
    Math.round(catalogMax * 0.5),
    Math.round(catalogMax * 0.75),
    catalogMax,
  ];

  const halfBand =
    visiblePoints.length > 1
      ? Math.max(16, plotW / ((visiblePoints.length - 1) * 2))
      : plotW / 2;

  return (
    <div className="card" id={id}>
      <div className="card-header" style={{ flexWrap: "wrap" }}>
        <div>
          <h3 className="card-title">
            Improvement Over Time · Score &amp; Functional Generators
            <SectionHashAnchor
              hash={hash}
              title="Copy direct link to Improvement Trend Chart"
              onSetHash={onSetHash}
            />
          </h3>
          <div className="card-sub">
            Popularity-weighted score (0–100) vs total functional framework generators across{" "}
            <code className="mono">cf</code> releases and daily sweeps
          </div>
        </div>

        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <div style={{ display: "inline-flex", gap: 4 }}>
            <button
              type="button"
              className={`btn btn-sm ${viewMode === "all" ? "btn-primary" : ""}`}
              onClick={() => setViewMode("all")}
            >
              All Sweeps
            </button>
            <button
              type="button"
              className={`btn btn-sm ${viewMode === "releases" ? "btn-primary" : ""}`}
              onClick={() => setViewMode("releases")}
            >
              By cf Release
            </button>
          </div>

          <button
            type="button"
            className={`btn btn-sm ${fullOnly ? "btn-primary" : ""}`}
            onClick={() => setFullOnly((v) => !v)}
            title="Filter out small 1-framework ad-hoc runs so full-matrix sweeps form a clean baseline"
          >
            Full sweeps only
          </button>

          <button
            type="button"
            className={`btn btn-sm ${showStageDepth ? "btn-primary" : ""}`}
            onClick={() => setShowStageDepth((v) => !v)}
            title="Overlay partial stage progression (Gen -> Smk) weighted by npm popularity"
          >
            Stage depth
          </button>

          {headerAction}
        </div>
      </div>

      {visiblePoints.length === 0 ? (
        <div className="empty-box">
          No completed migration sweeps matching this filter yet.
        </div>
      ) : (
        <>
          <div className="trend-legend">
            <span className="trend-legend-item">
              <span className="trend-swatch" style={{ background: "var(--accent)" }} />
              Weighted Score (0–100)
            </span>
            <span className="trend-legend-item">
              <span className="trend-swatch" style={{ background: "var(--emerald)" }} />
              Functional Generators (0–{catalogMax})
            </span>
            {showStageDepth && (
              <span className="trend-legend-item">
                <span
                  className="trend-swatch dashed"
                  style={{ borderColor: "var(--cyan)" }}
                />
                Stage Depth Score (0–100)
              </span>
            )}
            <span className="card-sub mono" style={{ marginLeft: "auto" }}>
              Click any point to inspect sweep &amp; diff
            </span>
          </div>

          <svg
            viewBox={`0 0 ${svgWidth} ${svgHeight}`}
            style={{ width: "100%", height: svgHeight, display: "block" }}
            role="img"
            aria-label="Migration autoconfig score and functional generators over time"
            onMouseLeave={() => setHoveredRunId(null)}
          >
            <defs>
              <linearGradient id="fbScoreGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#f38020" stopOpacity="0.22" />
                <stop offset="100%" stopColor="#f38020" stopOpacity="0.0" />
              </linearGradient>
            </defs>

            {/* Horizontal gridlines + left (score) & right (functional count) ticks */}
            {[0, 25, 50, 75, 100].map((val, idx) => {
              const y = getScoreY(val);
              const rightLabel = rightTicks[idx] ?? Math.round((val / 100) * catalogMax);
              return (
                <g key={val}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={svgWidth - padRight}
                    y2={y}
                    stroke={val === 0 ? "rgba(255,255,255,0.16)" : "rgba(255,255,255,0.06)"}
                    strokeDasharray={val === 0 ? undefined : "3 4"}
                  />
                  <text
                    x={padLeft - 8}
                    y={y + 4}
                    textAnchor="end"
                    fill="#f38020"
                    fontSize="10"
                    fontFamily="monospace"
                    opacity="0.85"
                  >
                    {val}
                  </text>
                  <text
                    x={svgWidth - padRight + 8}
                    y={y + 4}
                    textAnchor="start"
                    fill="#10b981"
                    fontSize="10"
                    fontFamily="monospace"
                    opacity="0.85"
                  >
                    {rightLabel}
                  </text>
                </g>
              );
            })}

            {/* Axes labels */}
            <text
              x={padLeft - 8}
              y={14}
              textAnchor="end"
              fill="#94a3b8"
              fontSize="9"
              fontFamily="monospace"
            >
              SCORE
            </text>
            <text
              x={svgWidth - padRight + 8}
              y={14}
              textAnchor="start"
              fill="#94a3b8"
              fontSize="9"
              fontFamily="monospace"
            >
              PASS/{catalogMax}
            </text>

            {/* Vertical cf release boundary markers */}
            {releaseMarkers.map(({ pt, idx }) => {
              const x = getX(idx, visiblePoints.length);
              const label = `cf ${pt.cfVersion}`;
              const pillW = Math.max(54, label.length * 6.5 + 12);
              const pillX = Math.max(
                padLeft,
                Math.min(svgWidth - padRight - pillW, x - pillW / 2),
              );
              return (
                <g key={`rel-${pt.runId}`}>
                  <line
                    x1={x}
                    y1={padTop}
                    x2={x}
                    y2={padTop + plotH}
                    stroke="rgba(56, 189, 248, 0.28)"
                    strokeDasharray="3 3"
                  />
                  <rect
                    x={pillX}
                    y={10}
                    width={pillW}
                    height={16}
                    rx={4}
                    fill="#161c2a"
                    stroke="rgba(56, 189, 248, 0.45)"
                  />
                  <text
                    x={pillX + pillW / 2}
                    y={21}
                    textAnchor="middle"
                    fill="#38bdf8"
                    fontSize="9.5"
                    fontFamily="monospace"
                  >
                    {label}
                  </text>
                </g>
              );
            })}

            {/* Area under score */}
            {scoreAreaPath && <path d={scoreAreaPath} fill="url(#fbScoreGrad)" />}

            {/* Optional stage depth dashed curve */}
            {showStageDepth && visiblePoints.length > 1 && (
              <path
                d={depthPath}
                fill="none"
                stroke="#38bdf8"
                strokeWidth="1.75"
                strokeDasharray="5 4"
                opacity="0.85"
              />
            )}

            {/* Total functional generators line */}
            {visiblePoints.length > 1 && (
              <path
                d={funcPath}
                fill="none"
                stroke="#10b981"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

            {/* Popularity-weighted score line */}
            {visiblePoints.length > 1 && (
              <path
                d={scorePath}
                fill="none"
                stroke="#f38020"
                strokeWidth="2.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

            {/* Points & interactive hover/click hit bands */}
            {visiblePoints.map((pt, idx) => {
              const x = getX(idx, visiblePoints.length);
              const scoreY = getScoreY(pt.weightedScore);
              const funcY = getFuncY(pt.functionalCount);
              const depthY = getScoreY(pt.stageDepthScore);
              const isSelected = pt.runId === selectedRunId;
              const isActive = activePoint?.runId === pt.runId;
              const bandX = Math.max(padLeft - 8, x - halfBand);
              const bandW = Math.min(svgWidth - padRight + 8 - bandX, halfBand * 2);

              const showXLabel =
                visiblePoints.length <= 8 ||
                idx === 0 ||
                idx === visiblePoints.length - 1 ||
                idx % Math.ceil(visiblePoints.length / 6) === 0;

              return (
                <g
                  key={pt.runId}
                  className={onSelectRun ? "trend-hit-group" : undefined}
                  onMouseEnter={() => setHoveredRunId(pt.runId)}
                  onClick={() => onSelectRun?.(pt.runId)}
                >
                  {isActive && (
                    <line
                      x1={x}
                      y1={padTop}
                      x2={x}
                      y2={padTop + plotH}
                      stroke="rgba(255,255,255,0.22)"
                    />
                  )}

                  {showStageDepth && (
                    <circle
                      cx={x}
                      cy={depthY}
                      r={isActive ? 4 : 3}
                      fill="#0b0e14"
                      stroke="#38bdf8"
                      strokeWidth="1.75"
                    />
                  )}

                  <circle
                    cx={x}
                    cy={funcY}
                    r={isActive || isSelected ? 5 : 3.75}
                    fill="#10b981"
                    stroke="#0b0e14"
                    strokeWidth="1.5"
                  />

                  <circle
                    cx={x}
                    cy={scoreY}
                    r={isActive || isSelected ? 5.5 : 4.25}
                    fill="#f38020"
                    stroke={isSelected ? "#eef2f6" : "#0b0e14"}
                    strokeWidth={isSelected ? "2" : "1.5"}
                  />

                  {showXLabel && (
                    <text
                      x={x}
                      y={svgHeight - 14}
                      textAnchor="middle"
                      fill={isActive ? "#eef2f6" : "#64748b"}
                      fontSize="10"
                      fontFamily="monospace"
                    >
                      {formatShortTime(pt.startedAt)}
                    </text>
                  )}

                  <rect
                    x={bandX}
                    y={padTop}
                    width={Math.max(12, bandW)}
                    height={plotH + 22}
                    fill="transparent"
                  />
                </g>
              );
            })}
          </svg>

          {activePoint && (
            <div className="trend-readout">
              <div className="trend-readout-item">
                <span className="chip mono">cf {activePoint.cfVersion}</span>
                <span className="mono" style={{ fontSize: 12 }}>
                  {formatShortTime(activePoint.startedAt)} UTC
                </span>
                <span className="card-sub mono">({activePoint.triggeredBy})</span>
              </div>

              <div className="trend-readout-item">
                <span className="card-sub">Score:</span>
                <strong className="mono" style={{ color: "var(--accent)" }}>
                  {activePoint.weightedScore.toFixed(1)}/100
                </strong>
                {activePoint.scoreDeltaFromPrev !== null && (
                  <span
                    className={`pill ${
                      activePoint.scoreDeltaFromPrev > 0
                        ? "pass"
                        : activePoint.scoreDeltaFromPrev < 0
                          ? "fail"
                          : "info"
                    }`}
                  >
                    {activePoint.scoreDeltaFromPrev > 0 ? "+" : ""}
                    {activePoint.scoreDeltaFromPrev.toFixed(1)}
                  </span>
                )}
              </div>

              <div className="trend-readout-item">
                <span className="card-sub">Functional:</span>
                <strong className="mono" style={{ color: "var(--emerald)" }}>
                  {activePoint.functionalCount}/{activePoint.totalFrameworks}
                </strong>
                <span className="card-sub mono">({activePoint.passRatePct.toFixed(0)}%)</span>
                {activePoint.functionalDeltaFromPrev !== null && (
                  <span
                    className={`pill ${
                      activePoint.functionalDeltaFromPrev > 0
                        ? "pass"
                        : activePoint.functionalDeltaFromPrev < 0
                          ? "fail"
                          : "info"
                    }`}
                  >
                    {activePoint.functionalDeltaFromPrev > 0 ? "+" : ""}
                    {activePoint.functionalDeltaFromPrev}
                  </span>
                )}
              </div>

              {showStageDepth && (
                <div className="trend-readout-item">
                  <span className="card-sub">Stage depth:</span>
                  <strong className="mono" style={{ color: "var(--cyan)" }}>
                    {activePoint.stageDepthScore.toFixed(1)}
                  </strong>
                </div>
              )}

              <div className="trend-readout-item" style={{ marginLeft: "auto" }}>
                {activePoint.improvedIds.length > 0 && (
                  <span
                    className="pill pass"
                    title={`Improved: ${activePoint.improvedIds.join(", ")}`}
                  >
                    +{activePoint.improvedIds.length} improved
                  </span>
                )}
                {activePoint.regressedIds.length > 0 && (
                  <span
                    className="pill fail"
                    title={`Regressed: ${activePoint.regressedIds.join(", ")}`}
                  >
                    -{activePoint.regressedIds.length} regressed
                  </span>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
