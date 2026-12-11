import { useEffect, useMemo, useRef, useState } from "react";
import type { EvalTaskResult, EvalTaskSpec } from "@flare-bench/core";
import { renderTaskPrompt, scoreToGrade } from "@flare-bench/core";
import { EVAL_TASK_GUIDES } from "../data/eval-guides.ts";
import {
  useScrollToElement,
  type RouterLinkProps,
} from "../hooks/useRouter.ts";
import { parseEvalTaskHash } from "../utils/router.ts";
import { InlineCodeText } from "./InlineCodeText.tsx";
import { SectionHashAnchor, ShareLinkButton } from "./ShareButton.tsx";
import { TaskArchitectureDiagram } from "./TaskArchitectureDiagram.tsx";

interface EvalTaskDetailProps {
  task: EvalTaskSpec;
  allTasks: EvalTaskSpec[];
  latestResult?: EvalTaskResult;
  modelName?: string;
  routeHash: string;
  externalHashSeq: number;
  onSetHash: (hash: string, opts?: { replace?: boolean }) => void;
  backLinkProps: RouterLinkProps;
  taskLinkProps: (taskId: string) => RouterLinkProps;
}

export function EvalTaskDetail({
  task,
  allTasks,
  latestResult,
  modelName,
  routeHash,
  externalHashSeq,
  onSetHash,
  backLinkProps,
  taskLinkProps,
}: EvalTaskDetailProps) {
  const parsedHash = useMemo(() => parseEvalTaskHash(routeHash), [routeHash]);
  const [showPrompt, setShowPrompt] = useState<boolean>(parsedHash.expandPrompt);
  const hashRef = useRef(routeHash);
  hashRef.current = routeHash;

  useEffect(() => {
    const current = parseEvalTaskHash(hashRef.current);
    setShowPrompt(current.expandPrompt);
  }, [task.id]);

  useEffect(() => {
    if (!externalHashSeq) return;
    const next = parseEvalTaskHash(routeHash);
    if (next.expandPrompt) {
      setShowPrompt(true);
    }
  }, [externalHashSeq, routeHash]);

  useScrollToElement(parsedHash.sectionId, externalHashSeq);

  const guide = EVAL_TASK_GUIDES[task.id];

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
          <a className="btn btn-sm" {...backLinkProps}>
            ← Back to Agent Benchmarks
          </a>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <ShareLinkButton label="Copy Share Link" />
            {allTasks.map((t) => (
              <a
                key={t.id}
                className={`btn btn-sm ${t.id === task.id ? "btn-primary" : ""}`}
                {...taskLinkProps(t.id)}
              >
                {t.id}
              </a>
            ))}
          </div>
        </div>

        <div className="card-header" style={{ marginBottom: 10 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 20 }}>
              {task.name}{" "}
              <span className="pill orange" style={{ marginLeft: 8 }}>
                {task.difficulty}
              </span>
            </h2>
            <p className="card-sub" style={{ fontSize: 13, marginTop: 6 }}>
              <InlineCodeText text={guide?.overview ?? task.tagline} />
            </p>
          </div>
          {latestResult && (
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
              <span className={`grade-badge grade-${scoreToGrade(latestResult.score.total)}`}>
                {latestResult.score.grade}
              </span>
              <div style={{ whiteSpace: "nowrap" }}>
                <div className="mono" style={{ fontWeight: 700, fontSize: 16 }}>
                  {latestResult.score.total.toFixed(1)} / 100
                </div>
                <div className="card-sub mono">
                  {modelName ?? "latest run"}
                </div>
              </div>
            </div>
          )}
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 14 }}>
          {task.primitives.map((p) => (
            <span key={p} className="chip">
              {p}
            </span>
          ))}
          {task.requiredBindings.map((b) => (
            <span key={b} className="pill info">
              binding: {b}
            </span>
          ))}
          {task.requiredExports.map((ex) => (
            <span key={ex} className="pill pass">
              export: {ex}
            </span>
          ))}
        </div>

        {guide?.whyItMattersOnEdge && (
          <div className="detail-banner" style={{ marginBottom: 16 }}>
            <strong>Why this benchmark tests frontier Cloudflare architecture:</strong>{" "}
            <span style={{ color: "var(--text-muted)" }}>
              <InlineCodeText text={guide.whyItMattersOnEdge} />
            </span>
          </div>
        )}

        <h3 className="card-title" id="architecture" style={{ marginBottom: 8 }}>
          Cloudflare Architecture &amp; Data Flow
          <SectionHashAnchor
            hash="architecture"
            title="Copy direct link to architecture diagram"
            onSetHash={onSetHash}
          />
        </h3>
        <TaskArchitectureDiagram taskId={task.id} />

        {guide && (
          <div className="grid-3" style={{ marginTop: 14 }}>
            <div style={{ background: "var(--bg-surface)", padding: 12, borderRadius: 8 }}>
              <div className="kpi-label" style={{ color: "var(--emerald)" }}>
                Hot Request Path
              </div>
              <div className="card-sub" style={{ marginTop: 6, fontSize: 12.5, lineHeight: 1.5 }}>
                <InlineCodeText text={guide.hotPath} />
              </div>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 12, borderRadius: 8 }}>
              <div className="kpi-label" style={{ color: "var(--amber)" }}>
                Async Settlement / Compaction Path
              </div>
              <div className="card-sub" style={{ marginTop: 6, fontSize: 12.5, lineHeight: 1.5 }}>
                <InlineCodeText text={guide.asyncPath} />
              </div>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 12, borderRadius: 8 }}>
              <div className="kpi-label" style={{ color: "var(--cyan)" }}>
                Control &amp; Query Path
              </div>
              <div className="card-sub" style={{ marginTop: 6, fontSize: 12.5, lineHeight: 1.5 }}>
                <InlineCodeText text={guide.controlPath} />
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="grid-2">
        <div className="card" id="grader">
          <h3 className="card-title" style={{ marginBottom: 10 }}>
            How We Grade It · Grader Checks &amp; Weights
            <SectionHashAnchor
              hash="grader"
              title="Copy direct link to grader checks"
              onSetHash={onSetHash}
            />
          </h3>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {(guide?.graderChecks ?? []).map((chk) => (
              <div
                key={chk.id}
                style={{
                  background: "var(--bg-surface)",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  padding: "10px 12px",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <strong style={{ fontSize: 12.5 }}>{chk.name}</strong>
                  <div style={{ display: "flex", gap: 6 }}>
                    <span className="chip">{chk.category}</span>
                    <span className="pill orange">w={chk.weight}</span>
                  </div>
                </div>
                <div className="card-sub" style={{ marginTop: 4 }}>
                  <InlineCodeText text={chk.whatItVerifies} />
                </div>
              </div>
            ))}
          </div>

          {guide?.commonPitfalls && guide.commonPitfalls.length > 0 && (
            <>
              <h4 style={{ margin: "16px 0 8px" }}>Common Agent Failure Modes</h4>
              <ul
                style={{
                  margin: 0,
                  paddingLeft: 18,
                  color: "var(--text-muted)",
                  fontSize: 12.5,
                  lineHeight: 1.6,
                }}
              >
                {guide.commonPitfalls.map((pit) => (
                  <li key={pit}>
                    <InlineCodeText text={pit} />
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>

        <div className="card" id="sla">
          <h3 className="card-title" style={{ marginBottom: 10 }}>
            SLA Budgets &amp; Required HTTP/WS API
            <SectionHashAnchor
              hash="sla"
              title="Copy direct link to SLA budgets"
              onSetHash={onSetHash}
            />
          </h3>
          <div className="grid-2 mono" style={{ fontSize: 12, marginBottom: 14 }}>
            <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 7 }}>
              <div className="card-sub">Target p99 / Min RPS</div>
              <strong>
                &le; {task.sla.targetP99Ms}ms / &ge; {task.sla.targetRps} RPS
              </strong>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 7 }}>
              <div className="card-sub">Startup / Max Gzip</div>
              <strong>
                &le; {task.sla.targetStartupMs}ms /{" "}
                {(task.sla.maxBundleGzipBytes / 1024).toFixed(0)} KB
              </strong>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 7 }}>
              <div className="card-sub">Target Cost / 1M Ops</div>
              <strong>&le; ${task.sla.targetCostPer1MUsd.toFixed(2)}</strong>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 7 }}>
              <div className="card-sub">D1 Rows/Op &amp; DO Storage</div>
              <strong>
                &le; {task.sla.maxD1RowsPerOp} /{" "}
                {Math.round(task.sla.maxDoStorageBytes / 1024)} KB
              </strong>
            </div>
          </div>

          {guide && (
            <>
              <h4 style={{ margin: "0 0 8px" }}>Required Endpoints Exercised</h4>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {guide.endpoints.map((ep) => (
                  <div
                    key={ep.path}
                    style={{
                      background: "var(--bg-surface)",
                      borderRadius: 7,
                      padding: "8px 10px",
                      border: "1px solid var(--border)",
                    }}
                  >
                    <div className="mono" style={{ fontSize: 12, fontWeight: 700 }}>
                      <span style={{ color: "var(--accent)", marginRight: 6 }}>
                        {ep.method}
                      </span>
                      {ep.path}
                    </div>
                    <div className="card-sub" style={{ marginTop: 3 }}>
                      <InlineCodeText text={ep.contract} />
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      {latestResult && (
        <div className="card" id="telemetry">
          <div className="card-header">
            <div>
              <h3 className="card-title">
                Measured Telemetry Snapshot · {modelName ?? latestResult.runId}
                <SectionHashAnchor
                  hash="telemetry"
                  title="Copy direct link to telemetry snapshot"
                  onSetHash={onSetHash}
                />
              </h3>
              <div className="card-sub mono">
                {latestResult.resources.workloadOps} measured ops · attempts{" "}
                {latestResult.attempts ?? 1} · {latestResult.evalDurationMs}ms total eval
              </div>
            </div>
            <span className={`pill ${latestResult.status === "passed" ? "pass" : "partial"}`}>
              {latestResult.status}
            </span>
          </div>

          <div className="grid-4 mono" style={{ fontSize: 12, marginBottom: 14 }}>
            <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 7 }}>
              <div className="card-sub">p50 / p95 / p99 / Max</div>
              <strong>
                {latestResult.latency.p50Ms} / {latestResult.latency.p95Ms} /{" "}
                {latestResult.latency.p99Ms} / {latestResult.latency.maxMs} ms
              </strong>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 7 }}>
              <div className="card-sub">Throughput &amp; CPU</div>
              <strong>
                {latestResult.latency.rps} RPS · {latestResult.resources.cpuMsPerReq}ms/req
              </strong>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 7 }}>
              <div className="card-sub">Startup / Gzip</div>
              <strong>
                {latestResult.resources.startupCpuMs}ms /{" "}
                {(latestResult.resources.bundleGzipBytes / 1024).toFixed(1)} KB
              </strong>
            </div>
            <div style={{ background: "var(--bg-surface)", padding: 10, borderRadius: 7 }}>
              <div className="card-sub">Est. Cost / 1M Ops</div>
              <strong>${latestResult.resources.estimatedCostPer1MOpsUsd.toFixed(4)}</strong>
            </div>
          </div>

          {latestResult.resources.costBreakdownUsd && (
            <>
              <h4 style={{ margin: "0 0 8px" }}>
                Normalized USD / 1M Operations Cost Breakdown (Workers Paid Pricing)
              </h4>
              <div className="grid-4 mono" style={{ fontSize: 12, marginBottom: 14 }}>
                {Object.entries(latestResult.resources.costBreakdownUsd).map(
                  ([k, val]) => (
                    <div
                      key={k}
                      style={{
                        background: "var(--bg-surface)",
                        padding: "8px 10px",
                        borderRadius: 6,
                        display: "flex",
                        justifyContent: "space-between",
                      }}
                    >
                      <span className="card-sub">{k}</span>
                      <strong>${Number(val).toFixed(4)}</strong>
                    </div>
                  ),
                )}
              </div>
            </>
          )}

          <h4 style={{ margin: "0 0 8px" }}>Executed Grader Check Results</h4>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {latestResult.checks.map((chk) => (
              <div
                key={chk.id}
                style={{
                  background: "var(--bg-surface)",
                  borderRadius: 7,
                  padding: "8px 10px",
                  border: "1px solid var(--border)",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>{chk.name}</span>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <span className="card-sub mono">{chk.durationMs}ms</span>
                    <span className={`pill ${chk.passed ? "pass" : "fail"}`}>
                      {chk.passed ? "PASS" : "FAIL"}
                    </span>
                  </div>
                </div>
                {chk.detail && (
                  <div className="card-sub mono" style={{ marginTop: 3 }}>
                    {chk.detail}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="card" id="prompt">
        <div className="card-header" style={{ marginBottom: showPrompt ? 12 : 0 }}>
          <div>
            <h3 className="card-title">
              Full Agent Task Prompt Specification
              <SectionHashAnchor
                hash="prompt"
                title="Copy direct link to full prompt spec"
                onActivate={() => setShowPrompt(true)}
                onSetHash={onSetHash}
              />
            </h3>
            <div className="card-sub">
              Exact specification passed to models/CLIs during Direction 1 evaluations
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              const next = !showPrompt;
              setShowPrompt(next);
              onSetHash(next ? "prompt" : "", { replace: true });
            }}
          >
            {showPrompt ? "Hide Prompt" : "View Full Prompt"}
          </button>
        </div>
        {showPrompt && (
          <pre className="terminal" style={{ maxHeight: 440 }}>
            {renderTaskPrompt(task)}
          </pre>
        )}
      </div>
    </>
  );
}
