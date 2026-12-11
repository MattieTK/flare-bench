import {
  addUsage,
  DO_BILLED_GB,
  DO_WS_MESSAGES_PER_REQUEST,
  priceMonthlyUsage,
  SECONDS_PER_MONTH,
  type Bill,
  type MonthlyUsage,
} from "./rate-card.ts";

/**
 * Measured efficiency.
 *
 * The harness meters what a candidate app actually does to each binding while a
 * task's workload runs (`UsageCounters`, one set per workload phase). A task
 * states the scale it is designed for (`ScaleProfile`: how often each phase
 * happens per month, how much data is retained). Projecting one onto the other
 * gives a monthly bill, which is what "is this a cost-efficient architecture?"
 * means in dollars — and lets a candidate be compared with the task's reference
 * solution under identical load.
 */

/** Raw usage counted by the meter over one workload phase. */
export interface UsageCounters {
  /** Billable Worker invocations: fetch, queue batch, scheduled, workflow start, Dynamic Worker call. */
  workerRequests: number;
  workerCpuMs: number;
  /** Durable Object fetch calls, RPC sessions and alarm invocations. */
  doRequests: number;
  /** Incoming WebSocket messages handled by Durable Objects. */
  doWsMessages: number;
  /** Wall-clock milliseconds spent inside Durable Object handlers. */
  doActiveMs: number;
  doRowsRead: number;
  doRowsWritten: number;
  d1Queries: number;
  d1RowsRead: number;
  d1RowsWritten: number;
  /** D1 queries that read far more rows than they returned (see `isScan`). */
  d1ScanQueries: number;
  kvReads: number;
  kvWrites: number;
  kvDeletes: number;
  kvLists: number;
  r2ClassA: number;
  r2ClassB: number;
  /** R2 list calls; already included in r2ClassA, tracked to explain it. */
  r2Lists: number;
  /** Queue operations (64 KB chunks written, read, deleted). */
  queueOperations: number;
  queueMessages: number;
  workflowInstances: number;
  workflowSteps: number;
  aiNeurons: number;
  analyticsDataPoints: number;
  /** Dynamic Workers loaded without a stable id. */
  dynamicWorkersUnkeyed: number;
  logBytes: number;
  /** WebSockets accepted with the Hibernation API vs the standard API inside a Durable Object. */
  wsHibernatable: number;
  wsStandard: number;
  /** setTimeout/setInterval calls inside a Durable Object, which block hibernation. */
  doTimers: number;
  /** Distinct Durable Object instances touched, and the busiest one's share of DO requests. */
  doObjects: number;
  doBusiestShare: number;
}

export function emptyCounters(): UsageCounters {
  return {
    workerRequests: 0,
    workerCpuMs: 0,
    doRequests: 0,
    doWsMessages: 0,
    doActiveMs: 0,
    doRowsRead: 0,
    doRowsWritten: 0,
    d1Queries: 0,
    d1RowsRead: 0,
    d1RowsWritten: 0,
    d1ScanQueries: 0,
    kvReads: 0,
    kvWrites: 0,
    kvDeletes: 0,
    kvLists: 0,
    r2ClassA: 0,
    r2ClassB: 0,
    r2Lists: 0,
    queueOperations: 0,
    queueMessages: 0,
    workflowInstances: 0,
    workflowSteps: 0,
    aiNeurons: 0,
    analyticsDataPoints: 0,
    dynamicWorkersUnkeyed: 0,
    logBytes: 0,
    wsHibernatable: 0,
    wsStandard: 0,
    doTimers: 0,
    doObjects: 0,
    doBusiestShare: 0,
  };
}

/** A query is a scan when it read at least 50 rows and at least 20x what it returned. */
export function isScan(rowsRead: number, rowsReturned: number): boolean {
  return rowsRead >= 50 && rowsRead >= 20 * Math.max(1, rowsReturned);
}

/** One class of operation in the task's workload, and how often it happens at scale. */
export interface WorkloadPhase {
  id: string;
  label: string;
  opsPerMonth: number;
  /**
   * The request path whose unit cost dominates the bill. Findings about
   * per-operation writes and lists only apply to hot phases.
   */
  hot?: boolean;
}

export interface ScaleProfile {
  /** One sentence a reader can sanity-check, e.g. "50M metered calls a month across 20k tenants". */
  description: string;
  phases: WorkloadPhase[];
  /**
   * Multiplier from the bytes the workload left behind to the bytes retained at
   * scale (e.g. workload wrote 200 events, production retains 500M -> 2.5e6).
   */
  storageScale?: number;
  /** Long-lived WebSocket load, for tasks that hold connections open. */
  connections?: {
    concurrent: number;
    perObject: number;
  };
}

export interface PhaseMeasurement {
  phaseId: string;
  /** Operations the workload performed in this phase. */
  ops: number;
  counters: UsageCounters;
}

export interface StoredBytes {
  d1: number;
  durableObjects: number;
  kv: number;
  r2: number;
}

const GB = 1024 * 1024 * 1024;

/** Monthly usage implied by one phase's measured counters at `opsPerMonth`. */
export function phaseMonthlyUsage(
  measurement: PhaseMeasurement,
  opsPerMonth: number,
): MonthlyUsage {
  const c = measurement.counters;
  const f = opsPerMonth / Math.max(1, measurement.ops);
  return {
    "workers.requests": (c.workerRequests + c.workflowInstances) * f,
    "workers.cpuMs": c.workerCpuMs * f,
    "do.requests":
      (c.doRequests + c.doWsMessages / DO_WS_MESSAGES_PER_REQUEST) * f,
    "do.durationGbS": (c.doActiveMs / 1000) * DO_BILLED_GB * f,
    "do.rowsRead": c.doRowsRead * f,
    "do.rowsWritten": c.doRowsWritten * f,
    "d1.rowsRead": c.d1RowsRead * f,
    "d1.rowsWritten": c.d1RowsWritten * f,
    "kv.reads": c.kvReads * f,
    "kv.writes": c.kvWrites * f,
    "kv.deletes": c.kvDeletes * f,
    "kv.lists": c.kvLists * f,
    "r2.classA": c.r2ClassA * f,
    "r2.classB": c.r2ClassB * f,
    "queues.operations": c.queueOperations * f,
    "workflows.steps": c.workflowSteps * f,
    "ai.neurons": c.aiNeurons * f,
    "analyticsEngine.dataPoints": c.analyticsDataPoints * f,
    // Billed per unique Worker per day; an unkeyed load is unique every time.
    "dynamicWorkers.uniquePerDay": c.dynamicWorkersUnkeyed * f,
    "logs.ingestGb": (c.logBytes * f) / GB,
  };
}

export type FindingSeverity = "high" | "medium" | "low";

export interface EfficiencyFinding {
  id: string;
  severity: FindingSeverity;
  title: string;
  /** The measurement that triggered the finding. */
  evidence: string;
  /** Marginal monthly cost attributable to the issue at the task's scale, when it can be isolated. */
  monthlyUsd?: number;
}

export interface PhaseCost {
  phaseId: string;
  label: string;
  ops: number;
  opsPerMonth: number;
  /** Marginal cost of this phase per million operations. */
  usdPerMillionOps: number;
  monthlyUsd: number;
}

export interface EfficiencyReport {
  profile: string;
  /** What the account would be invoiced: allowances and round-up applied. */
  bill: Bill;
  /** Cost with no allowances — the basis for comparing designs. */
  marginalBill: Bill;
  phases: PhaseCost[];
  findings: EfficiencyFinding[];
  /** Phases the profile lists but the workload did not measure. */
  unmeasuredPhases: string[];
}

function marginal(usage: MonthlyUsage): number {
  return priceMonthlyUsage(usage, { applyAllowances: false }).totalUsd;
}

function perOp(value: number, ops: number): number {
  return value / Math.max(1, ops);
}

const fmt = (v: number) =>
  v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toPrecision(2);

/**
 * Rules that flag a primitive being used against its pricing model. Each is
 * derived from a documented billing rule, fires on measured counters only, and
 * says what it saw. They explain a bill; the bill itself is the score.
 */
function findFindings(
  profile: ScaleProfile,
  measured: Array<{ phase: WorkloadPhase; m: PhaseMeasurement }>,
): EfficiencyFinding[] {
  const findings: EfficiencyFinding[] = [];

  for (const { phase, m } of measured) {
    const c = m.counters;
    const f = phase.opsPerMonth / Math.max(1, m.ops);
    const where = `phase "${phase.id}"`;

    if (c.d1ScanQueries > 0) {
      findings.push({
        id: "d1-table-scan",
        severity: "high",
        title: "D1 queries scan far more rows than they return",
        evidence: `${c.d1ScanQueries} of ${c.d1Queries} D1 queries in ${where} read >=20x the rows they returned (${fmt(perOp(c.d1RowsRead, m.ops))} rows read per op). D1 bills rows scanned, and scans grow with the table.`,
        monthlyUsd: marginal({ "d1.rowsRead": c.d1RowsRead * f }),
      });
    }

    if (phase.hot && perOp(c.kvWrites, m.ops) >= 0.5) {
      findings.push({
        id: "kv-write-on-hot-path",
        severity: "high",
        title: "KV is written on the hot path",
        evidence: `${fmt(perOp(c.kvWrites, m.ops))} KV writes per op in ${where}. KV writes cost $5/M (10x a KV read, 5x a D1 row) and a key accepts about one write per second.`,
        monthlyUsd: marginal({ "kv.writes": c.kvWrites * f }),
      });
    }

    if (c.workerRequests > 0 && c.doRequests / c.workerRequests >= 3) {
      findings.push({
        id: "chatty-durable-object-calls",
        severity: "medium",
        title: "Several Durable Object calls per request",
        evidence: `${fmt(c.doRequests / c.workerRequests)} Durable Object requests per Worker request in ${where}. Each is billed at $0.15/M; one call (or one RPC session returning a stub) is billed once.`,
        monthlyUsd: marginal({
          "do.requests": (c.doRequests - c.workerRequests) * f,
        }),
      });
    }

    if (phase.hot && perOp(c.r2Lists, m.ops) >= 0.5) {
      findings.push({
        id: "r2-list-on-hot-path",
        severity: "high",
        title: "R2 is listed on the hot path",
        evidence: `${fmt(perOp(c.r2Lists, m.ops))} R2 list calls per op in ${where}. ListObjects is a Class A operation ($4.50/M), priced like a write.`,
        monthlyUsd: marginal({ "r2.classA": c.r2Lists * f }),
      });
    }

    if (perOp(c.workflowSteps, m.ops) >= 5) {
      findings.push({
        id: "workflow-steps-per-op",
        severity: "medium",
        title: "Many Workflow steps per operation",
        evidence: `${fmt(perOp(c.workflowSteps, m.ops))} Workflow steps per op in ${where}. Steps are $8/M — one step costs as much as about 27 Worker requests.`,
        monthlyUsd: marginal({ "workflows.steps": c.workflowSteps * f }),
      });
    }

    if (c.dynamicWorkersUnkeyed > 0) {
      findings.push({
        id: "dynamic-worker-without-stable-id",
        severity: "high",
        title: "Dynamic Workers are loaded without a stable id",
        evidence: `${c.dynamicWorkersUnkeyed} unkeyed loads in ${where}. Each counts as a new unique Dynamic Worker at $0.002, about 6,600x the request fee.`,
        monthlyUsd: marginal({
          "dynamicWorkers.uniquePerDay": c.dynamicWorkersUnkeyed * f,
        }),
      });
    }

    if (
      phase.hot &&
      c.doRequests >= 20 &&
      c.doObjects >= 1 &&
      c.doBusiestShare >= 0.9 &&
      phase.opsPerMonth / SECONDS_PER_MONTH >= 500
    ) {
      findings.push({
        id: "single-durable-object-hotspot",
        severity: "high",
        title: "One Durable Object carries the hot path",
        evidence: `${fmt(c.doBusiestShare * 100)}% of Durable Object requests in ${where} hit one object, and the profile averages ${fmt(phase.opsPerMonth / SECONDS_PER_MONTH)} ops/s. A Durable Object is single-threaded; this design cannot reach the stated scale.`,
      });
    }
  }

  const all = measured.map(({ m }) => m.counters);
  const wsStandard = all.reduce((s, c) => s + c.wsStandard, 0);
  const doTimers = all.reduce((s, c) => s + c.doTimers, 0);
  const pinned = pinnedObjects(profile, wsStandard > 0 || doTimers > 0);
  if (wsStandard > 0) {
    findings.push({
      id: "websocket-without-hibernation",
      severity: "high",
      title: "WebSockets are accepted without the Hibernation API",
      evidence: `${wsStandard} WebSocket(s) accepted with the standard API inside a Durable Object. The object bills duration for as long as a socket is open; with ctx.acceptWebSocket() it bills only while handling messages.`,
      monthlyUsd: pinned
        ? marginal({ "do.durationGbS": pinned * SECONDS_PER_MONTH * DO_BILLED_GB })
        : undefined,
    });
  } else if (doTimers > 0) {
    findings.push({
      id: "timers-block-hibernation",
      severity: "medium",
      title: "Timers inside a Durable Object block hibernation",
      evidence: `${doTimers} setTimeout/setInterval call(s) inside a Durable Object. A pending timer keeps the object in memory and billing duration; alarms do not.`,
      monthlyUsd: pinned
        ? marginal({ "do.durationGbS": pinned * SECONDS_PER_MONTH * DO_BILLED_GB })
        : undefined,
    });
  }

  const order: Record<FindingSeverity, number> = { high: 0, medium: 1, low: 2 };
  return findings.sort(
    (a, b) =>
      order[a.severity] - order[b.severity] ||
      (b.monthlyUsd ?? 0) - (a.monthlyUsd ?? 0),
  );
}

/** Objects held in memory all month by connections that cannot hibernate. */
function pinnedObjects(profile: ScaleProfile, blocked: boolean): number {
  if (!blocked || !profile.connections) return 0;
  return Math.ceil(
    profile.connections.concurrent / Math.max(1, profile.connections.perObject),
  );
}

/**
 * Projects measured per-phase usage to the task's scale and prices it.
 * `stored` is what the workload left in each product's storage.
 */
export function projectEfficiency(
  profile: ScaleProfile,
  measurements: PhaseMeasurement[],
  stored: StoredBytes = { d1: 0, durableObjects: 0, kv: 0, r2: 0 },
): EfficiencyReport {
  const byId = new Map(measurements.map((m) => [m.phaseId, m]));
  const measured: Array<{ phase: WorkloadPhase; m: PhaseMeasurement }> = [];
  const unmeasuredPhases: string[] = [];
  let usage: MonthlyUsage = {};
  const phases: PhaseCost[] = [];

  for (const phase of profile.phases) {
    const m = byId.get(phase.id);
    if (!m || m.ops <= 0) {
      unmeasuredPhases.push(phase.id);
      continue;
    }
    measured.push({ phase, m });
    const phaseUsage = phaseMonthlyUsage(m, phase.opsPerMonth);
    usage = addUsage(usage, phaseUsage);
    const monthlyUsd = marginal(phaseUsage);
    phases.push({
      phaseId: phase.id,
      label: phase.label,
      ops: m.ops,
      opsPerMonth: phase.opsPerMonth,
      usdPerMillionOps:
        phase.opsPerMonth > 0
          ? Math.round((monthlyUsd / phase.opsPerMonth) * 1_000_000 * 10_000) /
            10_000
          : 0,
      monthlyUsd,
    });
  }

  const scale = profile.storageScale ?? 0;
  if (scale > 0) {
    usage = addUsage(usage, {
      "d1.storageGbMonth": (stored.d1 * scale) / GB,
      "do.storageGbMonth": (stored.durableObjects * scale) / GB,
      "kv.storageGbMonth": (stored.kv * scale) / GB,
      "r2.storageGbMonth": (stored.r2 * scale) / GB,
    });
  }

  const all = measured.map(({ m }) => m.counters);
  const blocked =
    all.some((c) => c.wsStandard > 0) || all.some((c) => c.doTimers > 0);
  const pinned = pinnedObjects(profile, blocked);
  if (pinned > 0) {
    usage = addUsage(usage, {
      "do.durationGbS": pinned * SECONDS_PER_MONTH * DO_BILLED_GB,
    });
  }

  return {
    profile: profile.description,
    bill: priceMonthlyUsage(usage),
    marginalBill: priceMonthlyUsage(usage, { applyAllowances: false }),
    phases,
    findings: findFindings(profile, measured),
    unmeasuredPhases,
  };
}

/** Cost ratios within this band of the reference are treated as equal (run-to-run noise). */
export const COST_RATIO_TOLERANCE = 1.1;

/**
 * Scores a candidate's projected cost against the reference solution's under
 * the same profile. 100 up to 1.1x the reference, then 100 / (1 + excess / 2):
 * about 51 at 3x, 18 at 10x, 6 at 30x. The curve never reaches zero, so two
 * wasteful designs are still ordered.
 */
export function scoreCostRatio(candidateUsd: number, referenceUsd: number): number {
  if (!(referenceUsd > 0)) return candidateUsd > 0 ? 0 : 100;
  const excess = Math.max(0, candidateUsd / referenceUsd - COST_RATIO_TOLERANCE);
  return Math.round((100 / (1 + excess / 2)) * 10) / 10;
}
