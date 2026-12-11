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
  embedded?: boolean;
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
  embedded = false,
}: MigrationTrendChartProps) {
  const [viewMode, setViewMode] = useState<"all" | "releases">("all");
  const [fullOnly, setFullOnly] = useState(true);
  const [showStageDepth, setShowStageDepth] = useState(false);
  const [hoveredRunId, setHoveredRunId] = useState<string | null>(null);

  const visiblePoints = useMemo<MigrationTrendPoint[]>(() => {
    const raw = history?.points ?? [];
    const base = fullOnly ? raw.filter((p) => p.isFullMatrix) : raw;
    if (viewMode === "all") return base;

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

  const svgWidth = compact ? 620 : 860;
  const svgHeight = compact ? 205 : 250;
  const padLeft = 42;
  const padRight = 44;
  const padTop = 32;
  const padBottom = 34;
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
    <div className={embedded ? undefined : "card"} id={id}>
      <div className="card-header" style={{ flexWrap: "wrap" }}>
        <div>
          <h3 className="card-title">
            Migration trend
            <SectionHashAnchor
              hash={hash}
              title="Copy link to migration trend"
              onSetHash={onSetHash}
            />
          </h3>
          <div className="card-sub">
            Weighted score and passing frameworks across{" "}
            <code className="mono">cf</code> releases
          </div>
        </div>

        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          <div className="seg-control">
            <button
              type="button"
              className={`seg-btn ${viewMode === "all" ? "active" : ""}`}
              onClick={() => setViewMode("all")}
            >
              All runs
            </button>
            <button
              type="button"
              className={`seg-btn ${viewMode === "releases" ? "active" : ""}`}
              onClick={() => setViewMode("releases")}
            >
              By release
            </button>
          </div>

          {!compact && (
            <>
              <button
                type="button"
                className={`filter-btn ${fullOnly ? "active" : ""}`}
                onClick={() => setFullOnly((v) => !v)}
                title="Hide single-framework runs"
              >
                Full sweeps
              </button>

              <button
                type="button"
                className={`filter-btn ${showStageDepth ? "active" : ""}`}
                onClick={() => setShowStageDepth((v) => !v)}
                title="Overlay partial stage progress (Gen to Smk)"
              >
                Stage depth
              </button>
            </>
          )}

          {headerAction}
        </div>
      </div>

      {visiblePoints.length === 0 ? (
        <div className="empty-box">
          No migration sweeps match this filter yet.
        </div>
      ) : (
        <>
          <div className="trend-legend">
            <span className="trend-legend-item">
              <span className="trend-swatch" style={{ background: "var(--accent)" }} />
              Weighted score
            </span>
            <span className="trend-legend-item">
              <span
                className="trend-swatch dashed"
                style={{ borderColor: "var(--text)" }}
              />
              Passing (0–{catalogMax})
            </span>
            {showStageDepth && (
              <span className="trend-legend-item">
                <span
                  className="trend-swatch dashed"
                  style={{ borderColor: "var(--cyan)" }}
                />
                Stage depth
              </span>
            )}
            {!compact && (
              <span className="card-sub mono" style={{ marginLeft: "auto" }}>
                Click a point to inspect
              </span>
            )}
          </div>

          <svg
            viewBox={`0 0 ${svgWidth} ${svgHeight}`}
            style={{ width: "100%", height: svgHeight, display: "block" }}
            role="img"
            aria-label="Migration score and passing frameworks over time"
            onMouseLeave={() => setHoveredRunId(null)}
          >
            <defs>
              <linearGradient id="fbScoreGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#ea580c" stopOpacity="0.11" />
                <stop offset="100%" stopColor="#ea580c" stopOpacity="0.0" />
              </linearGradient>
            </defs>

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
                    stroke={val === 0 ? "#d9dde5" : "#f0f2f5"}
                  />
                  <text
                    x={padLeft - 8}
                    y={y + 3.5}
                    textAnchor="end"
                    fill="#868c98"
                    fontSize="10"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {val}
                  </text>
                  <text
                    x={svgWidth - padRight + 8}
                    y={y + 3.5}
                    textAnchor="start"
                    fill="#868c98"
                    fontSize="10"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {rightLabel}
                  </text>
                </g>
              );
            })}

            {!compact && (
              <>
                <text
                  x={padLeft - 8}
                  y={14}
                  textAnchor="end"
                  fill="#868c98"
                  fontSize="9"
                  fontFamily="JetBrains Mono, monospace"
                >
                  SCORE
                </text>
                <text
                  x={svgWidth - padRight + 8}
                  y={14}
                  textAnchor="start"
                  fill="#868c98"
                  fontSize="9"
                  fontFamily="JetBrains Mono, monospace"
                >
                  PASS/{catalogMax}
                </text>
              </>
            )}

            {releaseMarkers.map(({ pt, idx }) => {
              const x = getX(idx, visiblePoints.length);
              const label = `cf ${pt.cfVersion}`;
              const pillW = Math.max(52, label.length * 6.2 + 12);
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
                    stroke="#e4e7ec"
                    strokeDasharray="3 3"
                  />
                  <rect
                    x={pillX}
                    y={8}
                    width={pillW}
                    height={16}
                    rx={3}
                    fill="#f7f8fa"
                    stroke="#d9dde5"
                  />
                  <text
                    x={pillX + pillW / 2}
                    y={19}
                    textAnchor="middle"
                    fill="#525866"
                    fontSize="9.5"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {label}
                  </text>
                </g>
              );
            })}

            {scoreAreaPath && <path d={scoreAreaPath} fill="url(#fbScoreGrad)" />}

            {showStageDepth && visiblePoints.length > 1 && (
              <path
                d={depthPath}
                fill="none"
                stroke="#0369a1"
                strokeWidth="1.5"
                strokeDasharray="4 4"
                opacity="0.8"
              />
            )}

            {visiblePoints.length > 1 && (
              <path
                d={funcPath}
                fill="none"
                stroke="#0f1115"
                strokeWidth="1.6"
                strokeDasharray="3 3"
                opacity="0.55"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

            {visiblePoints.length > 1 && (
              <path
                d={scorePath}
                fill="none"
                stroke="#ea580c"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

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
                visiblePoints.length <= 6 ||
                idx === 0 ||
                idx === visiblePoints.length - 1 ||
                idx % Math.ceil(visiblePoints.length / 5) === 0;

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
                      stroke="#cdd2dc"
                    />
                  )}

                  {showStageDepth && (
                    <circle
                      cx={x}
                      cy={depthY}
                      r={isActive ? 3.5 : 2.5}
                      fill="#ffffff"
                      stroke="#0369a1"
                      strokeWidth="1.5"
                    />
                  )}

                  <circle
                    cx={x}
                    cy={funcY}
                    r={isActive || isSelected ? 3.5 : 2.5}
                    fill="#525866"
                    stroke="#ffffff"
                    strokeWidth="1.2"
                  />

                  <circle
                    cx={x}
                    cy={scoreY}
                    r={isActive || isSelected ? 4.2 : 3.2}
                    fill="#ea580c"
                    stroke={isSelected ? "#0f1115" : "#ffffff"}
                    strokeWidth="1.5"
                  />

                  {showXLabel && (
                    <text
                      x={x}
                      y={svgHeight - 10}
                      textAnchor="middle"
                      fill={isActive ? "#0f1115" : "#868c98"}
                      fontSize="10"
                      fontWeight={isActive ? "600" : "400"}
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {formatShortTime(pt.startedAt)}
                    </text>
                  )}

                  <rect
                    x={bandX}
                    y={padTop}
                    width={Math.max(12, bandW)}
                    height={plotH + 20}
                    fill="transparent"
                  />
                </g>
              );
            })}
          </svg>

          {activePoint && !compact && (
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
                <span className="card-sub">Passing:</span>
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
