import type { BuiltConfig } from "./built-config.ts";
import type { UsageCounters } from "./usage.ts";
import type { MeasuredUsage } from "./usage-spans.ts";

/**
 * What a solution is made of.
 *
 * A task that leaves the architecture to the agent needs a way to say which
 * architecture came back. A fingerprint has two sources, and neither is the
 * source code: what the build output declares, and what the runtime recorded
 * the app doing while the grader drove it. The second is the one that
 * matters. A config can declare a queue nothing sends to; the meter cannot
 * be told a Durable Object handled a request that it did not.
 *
 * The label is the set of products the measured workload touched, so two
 * sessions that both "used D1" get the same label and their bills can be
 * compared as two takes on one design. The per-operation numbers are what
 * separates those takes: rows written per batch is the difference between a
 * $26 design and a $12,000 one on the metering task.
 */
export interface DesignFingerprint {
  /** Products in the production build's bindings, exports and triggers. */
  declared: string[];
  /** Products the app touched at any point of the graded run. */
  exercised: string[];
  /** Products the task's workload phases touched: what the design is, as measured. */
  workload: string[];
  /** Declared and never touched, even by setup: configuration that does nothing here. */
  declaredUnused: string[];
  /** `workload` joined with " + ", or "worker only" when the workload touched nothing else. */
  label: string;
  /** What one operation of each workload phase did. */
  perOperation: PhaseShape[];
}

/** Billable units per operation of one phase, rounded to two places. */
export interface PhaseShape {
  phaseId: string;
  ops: number;
  workerRequests: number;
  doRequests: number;
  rowsWritten: number;
  rowsRead: number;
  kvOps: number;
  r2Ops: number;
  queueOps: number;
  workflowSteps: number;
}

/** Binding, export and trigger types as products. Plain values (vars, secrets) are not design. */
const DECLARED: Record<string, string | null> = {
  "durable-object": "durable-object",
  d1: "d1",
  kv: "kv",
  r2: "r2",
  queue: "queue",
  workflow: "workflow",
  worker: "service-binding",
  service: "service-binding",
  "worker-entrypoint": null,
  ai: "ai",
  "analytics-engine": "analytics-engine",
  "worker-loader": "dynamic-worker",
  scheduled: "cron",
  json: null,
  text: null,
  secret: null,
  var: null,
  assets: "assets",
};

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

/** The products a build output declares. Types this does not know are kept as they are written. */
export function declaredProducts(config: BuiltConfig | null): string[] {
  if (!config) return [];
  const out: string[] = [];
  const add = (type: string) => {
    const mapped = type in DECLARED ? DECLARED[type] : type;
    if (mapped) out.push(mapped);
  };
  for (const worker of config.workers) {
    for (const b of worker.bindings) add(b.type);
    for (const e of worker.exports) add(e.type);
    for (const t of worker.triggers) add(t.type);
  }
  return sortedUnique(out);
}

/** The products a set of counters shows were used. */
export function exercisedProducts(c: UsageCounters, unpriced: Record<string, number> = {}): string[] {
  const out: string[] = [];
  if (c.doRequests > 0 || c.doWsMessages > 0 || c.doRowsRead > 0 || c.doRowsWritten > 0) out.push("durable-object");
  if (c.d1Queries > 0 || c.d1RowsRead > 0 || c.d1RowsWritten > 0) out.push("d1");
  if (c.kvReads + c.kvWrites + c.kvDeletes + c.kvLists > 0) out.push("kv");
  if (c.r2ClassA + c.r2ClassB > 0) out.push("r2");
  if (c.queueOperations > 0 || c.queueMessages > 0) out.push("queue");
  if (c.workflowInstances > 0 || c.workflowSteps > 0) out.push("workflow");
  if (c.aiNeurons > 0) out.push("ai");
  if (c.analyticsDataPoints > 0) out.push("analytics-engine");
  if (c.dynamicWorkersUnkeyed > 0) out.push("dynamic-worker");
  // The Cache API has no price, so it is not in the counters; the meter notes its calls by name.
  if (Object.entries(unpriced).some(([name, n]) => n > 0 && name !== "outbound_fetch")) out.push("cache");
  return sortedUnique(out);
}

const round2 = (v: number) => Math.round(v * 100) / 100;

export function phaseShape(phaseId: string, ops: number, c: UsageCounters): PhaseShape {
  const per = (v: number) => round2(v / Math.max(1, ops));
  return {
    phaseId,
    ops,
    workerRequests: per(c.workerRequests),
    doRequests: per(c.doRequests + c.doWsMessages),
    rowsWritten: per(c.d1RowsWritten + c.doRowsWritten),
    rowsRead: per(c.d1RowsRead + c.doRowsRead),
    kvOps: per(c.kvReads + c.kvWrites + c.kvDeletes + c.kvLists),
    r2Ops: per(c.r2ClassA + c.r2ClassB),
    queueOps: per(c.queueOperations),
    workflowSteps: per(c.workflowSteps),
  };
}

export const WORKER_ONLY = "worker only";

/** Null when the run was not metered: a fingerprint from the config alone would only repeat it. */
export function fingerprintDesign(config: BuiltConfig | null, usage: MeasuredUsage | undefined): DesignFingerprint | null {
  if (!usage) return null;
  const declared = declaredProducts(config);
  const exercised = exercisedProducts(usage.total, usage.unpriced);
  const workload = sortedUnique(usage.phases.flatMap((p) => exercisedProducts(p.counters)));
  // A consumer or a cron is how a product is used, not a product that can be touched.
  const touchable = (p: string) => p !== "cron" && p !== "service-binding" && p !== "assets";
  return {
    declared,
    exercised,
    workload,
    declaredUnused: declared.filter((p) => touchable(p) && !exercised.includes(p)),
    label: workload.length ? workload.join(" + ") : WORKER_ONLY,
    perOperation: usage.phases.map((p) => phaseShape(p.phaseId, p.ops, p.counters)),
  };
}

/** One line for a terminal or a table cell: the label and what the hot phase did per operation. */
export function describeDesign(design: DesignFingerprint, hotPhaseId?: string): string {
  const shape = design.perOperation.find((p) => p.phaseId === hotPhaseId) ?? design.perOperation[0];
  if (!shape) return design.label;
  const parts: string[] = [];
  if (shape.rowsWritten > 0) parts.push(`${shape.rowsWritten} rows written`);
  if (shape.doRequests > 0) parts.push(`${shape.doRequests} object requests`);
  if (shape.kvOps > 0) parts.push(`${shape.kvOps} KV ops`);
  if (shape.r2Ops > 0) parts.push(`${shape.r2Ops} R2 ops`);
  if (shape.queueOps > 0) parts.push(`${shape.queueOps} queue ops`);
  if (shape.workflowSteps > 0) parts.push(`${shape.workflowSteps} workflow steps`);
  if (shape.rowsRead >= 50) parts.push(`${shape.rowsRead} rows read`);
  return parts.length ? `${design.label} (${parts.join(", ")} per ${shape.phaseId})` : design.label;
}
