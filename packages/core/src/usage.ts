import {
  addUsage,
  DO_BILLED_GB,
  DO_WS_MESSAGES_PER_REQUEST,
  priceMonthlyUsage,
  SECONDS_PER_MONTH,
  type Bill,
  type MonthlyUsage,
} from "./rate-card.ts";
import type { PeakSpec } from "./peak-throughput.ts";
import { PLATFORM_LIMITS } from "./platform-limits.ts";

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

/**
 * A stretch of traffic at the profile's own rates, in real time.
 *
 * A phase is driven as fast as the app accepts it and projected by operation
 * count, which is right for work a request does and wrong for work a timer
 * does: how much a flush every minute has to write depends on how much
 * arrived in that minute. A profile with `steady` has its grader send this
 * many seconds of traffic at the stated rates, and what scheduled handlers
 * do in that time is billed by the clock.
 */
export interface SteadyTraffic {
  seconds: number;
}

/** The meter window a grader opens around its steady traffic. */
export const STEADY_PHASE_ID = "steady";
/** The bill line for scheduled work. */
export const BACKGROUND_PHASE_ID = "background";

/**
 * What scheduled handlers (Durable Object alarms, cron runs) did under steady
 * traffic, and how much traffic time that work accounts for.
 */
export interface BackgroundMeasurement {
  /** Length of the steady stretch. */
  steadySeconds: number;
  /** Scheduled runs that began inside it. */
  runs: number;
  /**
   * `cadence`: at least two runs. The counters are every run after the first,
   * and `seconds` is the time from the first run to the last, so each counted
   * run is charged with exactly the traffic that arrived since the run before
   * it. The first run is left out because it may be clearing what an earlier
   * burst left behind.
   *
   * `single-run`: one run. Its counters stand for the whole stretch, which is
   * an estimate: the run may include earlier work, and its period is unknown.
   *
   * `none`: nothing scheduled ran.
   */
  basis: "cadence" | "single-run" | "none";
  seconds: number;
  counters: UsageCounters;
  /** Median seconds between consecutive runs, with at least two. */
  intervalSeconds: number | null;
  /** Scheduled runs outside the steady stretch. They are in no bill. */
  runsElsewhere: number;
  /** An alarm was set for a time after the stretch ended. */
  alarmPending: boolean;
}

/**
 * Things the task's scale has a number of whether or not anybody is asking
 * for them: accounts with a recurring award, open subscriptions, tenants.
 *
 * A phase scales what is asked for, and the steady stretch scales what timers
 * do under that traffic. Neither sees work that grows with how many things
 * exist. An account that looks every second whether anything is due costs
 * almost the same under the suite as one that waits for its time, because the
 * suite made a dozen accounts and the brief has forty thousand. A profile with
 * `standing` has its grader hold some of these things at rest, twice, in
 * different numbers (`PhaseMeter.rest`). What scheduled handlers do for each
 * thing added is billed for every one of `count`, every second of the month.
 */
export interface StandingPopulation {
  /** What the things are, as the brief names them, in the plural: "accounts with a recurring award". */
  label: string;
  /** How many exist at the task's scale. */
  count: number;
}

/** The bill line for what things at rest cost. */
export const STANDING_PHASE_ID = "standing";

/**
 * How much one added thing has to do in a stretch before the difference
 * between two stretches is taken to be the things' doing. Below it a
 * difference is a timer that fell just inside one stretch and just outside
 * the other, and every unit of it would be multiplied by the whole
 * population.
 */
export const STANDING_NOISE = 0.1;

/** One stretch with a number of things at rest and nothing asked of the app. */
export interface StandingStretch {
  /** How many of the things existed. */
  population: number;
  seconds: number;
  /** Scheduled runs that began in it. */
  runs: number;
  /** What those runs did. */
  counters: UsageCounters;
  /** The most calls any one of those invocations made. */
  mostCalls: number;
}

/**
 * What scheduled handlers did with things at rest, and how much of it the
 * things account for.
 */
export interface StandingMeasurement {
  /**
   * `difference`: two stretches with different numbers at rest. `none`: fewer
   * than two stretches, or the same number in each, so nothing can be said.
   */
  basis: "difference" | "none";
  /** The stretch with the fewest things at rest, and the one with the most. */
  low?: StandingStretch;
  high?: StandingStretch;
  /** Thing-seconds `counters` account for: the things added between the two, for the length of the second. */
  thingSeconds: number;
  /**
   * What the added things did. Handlers are compared kind by kind (alarms,
   * each Worker's scheduled handler). Where a kind ran as often in both
   * stretches it is the same timers, and what counts is how much more each
   * run did; where it ran more often, the runs added. A difference smaller
   * than `STANDING_NOISE` for each thing added is left out.
   */
  counters: UsageCounters;
  /** Scheduled runs the added things account for. */
  runs: number;
}

export interface ScaleProfile {
  /** One sentence a reader can sanity-check, e.g. "50M metered calls a month across 20k tenants". */
  description: string;
  phases: WorkloadPhase[];
  /** Present when scheduled work is measured under traffic at the stated rates. */
  steady?: SteadyTraffic;
  /** Present when what things at rest cost is measured. */
  standing?: StandingPopulation;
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
  /**
   * The busiest moments the app must be able to take. The monthly volumes
   * above decide the bill; these decide whether the design can run at all,
   * because every object, database, key and queue has a rate it cannot pass.
   * The grader runs each at small shares of its rates (`PhaseMeter.peak`).
   */
  peaks?: PeakSpec[];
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

  return sortFindings(findings);
}

function sortFindings(findings: EfficiencyFinding[]): EfficiencyFinding[] {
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
  background?: BackgroundMeasurement,
  standing?: StandingMeasurement,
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

  // Scheduled work, by the clock: what ran per second of steady traffic,
  // for every second of the month.
  let backgroundUsd = 0;
  if (profile.steady) {
    if (!background) {
      unmeasuredPhases.push(STEADY_PHASE_ID);
    } else if (background.basis !== "none" && background.seconds > 0) {
      const counted = background.basis === "cadence" ? background.runs - 1 : background.runs;
      const backgroundUsage = phaseMonthlyUsage(
        { phaseId: BACKGROUND_PHASE_ID, ops: background.seconds, counters: background.counters },
        SECONDS_PER_MONTH,
      );
      usage = addUsage(usage, backgroundUsage);
      backgroundUsd = marginal(backgroundUsage);
      const runsPerMonth = (counted / background.seconds) * SECONDS_PER_MONTH;
      phases.push({
        phaseId: BACKGROUND_PHASE_ID,
        label: "Work on a timer (runs)",
        ops: counted,
        opsPerMonth: Math.round(runsPerMonth),
        usdPerMillionOps:
          runsPerMonth > 0 ? Math.round((backgroundUsd / runsPerMonth) * 1_000_000 * 10_000) / 10_000 : 0,
        monthlyUsd: backgroundUsd,
      });
    }
  }

  // What exists, at rest: what each thing added between two quiet stretches
  // did, for every such thing at the task's scale and every second of the
  // month.
  let standingUsd = 0;
  if (profile.standing) {
    if (!standing || standing.basis === "none") {
      unmeasuredPhases.push(STANDING_PHASE_ID);
    } else {
      const standingUsage = phaseMonthlyUsage(
        { phaseId: STANDING_PHASE_ID, ops: standing.thingSeconds, counters: standing.counters },
        profile.standing.count * SECONDS_PER_MONTH,
      );
      usage = addUsage(usage, standingUsage);
      standingUsd = marginal(standingUsage);
      phases.push({
        phaseId: STANDING_PHASE_ID,
        label: `At rest (${profile.standing.label})`,
        ops: (standing.high?.population ?? 0) - (standing.low?.population ?? 0),
        opsPerMonth: profile.standing.count,
        usdPerMillionOps:
          profile.standing.count > 0
            ? Math.round((standingUsd / profile.standing.count) * 1_000_000 * 10_000) / 10_000
            : 0,
        monthlyUsd: standingUsd,
      });
    }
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

  const marginalBill = priceMonthlyUsage(usage, { applyAllowances: false });
  const findings = findFindings(profile, measured);
  if (profile.steady && background) {
    findings.push(...backgroundFindings(background, backgroundUsd, marginalBill.totalUsd));
  }
  if (profile.standing && standing) {
    findings.push(...standingFindings(profile.standing, standing, standingUsd));
  }
  return {
    profile: profile.description,
    bill: priceMonthlyUsage(usage),
    marginalBill,
    phases,
    findings: sortFindings(findings),
    unmeasuredPhases,
  };
}

/** What the bill says, and does not say, about work done on a timer. */
function backgroundFindings(
  background: BackgroundMeasurement,
  monthlyUsd: number,
  totalUsd: number,
): EfficiencyFinding[] {
  const findings: EfficiencyFinding[] = [];
  const c = background.counters;
  const written = c.d1RowsWritten + c.doRowsWritten;
  const whole = (v: number) => Math.round(v).toLocaleString("en-US");
  const minutes = whole(background.steadySeconds / 60);

  if (background.basis === "cadence") {
    const counted = background.runs - 1;
    const share = totalUsd > 0 ? monthlyUsd / totalUsd : 0;
    if (monthlyUsd >= 1 && share >= 0.1) {
      findings.push({
        id: "timer-work",
        severity: share >= 0.5 ? "high" : "medium",
        title: `Work on a timer is ${Math.round(share * 100)}% of the bill`,
        evidence: `Under traffic at the stated rates a scheduled handler ran about every ${whole(background.intervalSeconds ?? 0)} s and wrote ${whole(written / Math.max(1, counted))} rows a run (${counted} runs measured). How much a run has to write depends on how much arrived since the last one, so the same data saved less often costs less.`,
        monthlyUsd,
      });
    }
  } else if (background.basis === "single-run") {
    findings.push({
      id: "timer-ran-once",
      severity: "low",
      title: "A timer ran once under steady traffic, so its cost is an estimate",
      evidence: `One scheduled run in ${minutes} minutes of traffic at the stated rates (${whole(written)} rows written). It is billed as if it recurred once per ${minutes} minutes; it may include work left over from the burst before, and its real period is not known.`,
      monthlyUsd,
    });
  } else if (background.alarmPending) {
    findings.push({
      id: "timer-not-seen",
      severity: "low",
      title: "An alarm is set and did not run under steady traffic",
      evidence: `An alarm was scheduled for after the ${minutes} minutes of traffic at the stated rates ended. Whatever it does is not in this bill.`,
    });
  } else if (background.runsElsewhere > 0) {
    findings.push({
      id: "timer-not-seen",
      severity: "low",
      title: "Scheduled work ran during the burst workload and never under steady traffic",
      evidence: `${background.runsElsewhere} scheduled run(s) outside the ${minutes} minutes of traffic at the stated rates and none inside. Their cost is not in this bill.`,
    });
  }
  return findings;
}

/** What the bill says about things that exist and are not being asked for. */
/** One line for a log: what the two stretches at rest showed, and what it comes to. */
export function describeStanding(
  population: StandingPopulation,
  standing: StandingMeasurement | undefined,
  monthlyUsd: number | undefined,
): string {
  const whole = (v: number) => Math.round(v).toLocaleString("en-US");
  const { low, high } = standing ?? {};
  if (!standing || standing.basis === "none" || !low || !high) {
    return `At rest: not measured. The suite did not hold two different numbers of ${population.label} at rest.`;
  }
  const c = standing.counters;
  const kv = c.kvReads + c.kvWrites + c.kvLists + c.kvDeletes;
  const did = [
    standing.runs > 0 ? `${whole(standing.runs)} scheduled runs` : "",
    c.doRequests > 0 ? `${whole(c.doRequests)} Durable Object requests` : "",
    c.doRowsWritten + c.d1RowsWritten > 0 ? `${whole(c.doRowsWritten + c.d1RowsWritten)} rows written` : "",
    c.doRowsRead + c.d1RowsRead > 0 ? `${whole(c.doRowsRead + c.d1RowsRead)} rows read` : "",
    kv > 0 ? `${whole(kv)} KV operations` : "",
  ].filter(Boolean);
  const usd =
    monthlyUsd === undefined
      ? ""
      : ` For ${whole(population.count)}, all month: $${monthlyUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`;
  return (
    `At rest: ${whole(low.population)} ${population.label} for ${whole(low.seconds)} s, then ${whole(high.population)} for ${whole(high.seconds)} s. ` +
    `Scheduled runs: ${whole(low.runs)}, then ${whole(high.runs)}. Most calls from one of them: ${whole(low.mostCalls)}, then ${whole(high.mostCalls)}. ` +
    `The ${whole(high.population - low.population)} added account for ${did.join(", ") || "nothing"}.${usd}`
  );
}

function standingFindings(
  population: StandingPopulation,
  standing: StandingMeasurement,
  monthlyUsd: number,
): EfficiencyFinding[] {
  const subrequestLimit = PLATFORM_LIMITS["subrequests-per-invocation"].limit;
  const { low, high } = standing;
  if (standing.basis === "none" || !low || !high) return [];
  const findings: EfficiencyFinding[] = [];
  const whole = (v: number) => Math.round(v).toLocaleString("en-US");
  const added = high.population - low.population;
  const held = `With ${whole(high.population)} ${population.label} at rest and nothing asked of the app`;

  if (monthlyUsd >= 0.01) {
    const c = standing.counters;
    const did = [
      standing.runs > 0 ? `${whole(standing.runs)} more scheduled runs` : "",
      c.doRequests > 0 ? `${whole(c.doRequests)} more Durable Object requests` : "",
      c.doRowsWritten + c.d1RowsWritten > 0 ? `${whole(c.doRowsWritten + c.d1RowsWritten)} more rows written` : "",
      c.doRowsRead + c.d1RowsRead > 0 ? `${whole(c.doRowsRead + c.d1RowsRead)} more rows read` : "",
    ].filter(Boolean);
    const every = standing.runs > 0 ? ` That is a run about every ${fmtSeconds((added * high.seconds) / standing.runs)} for each of them.` : "";
    findings.push({
      id: "work-at-rest",
      severity: monthlyUsd >= 1 ? "high" : "low",
      title: `Work is done for every one of the ${population.label}, whether or not anything is due`,
      evidence: `${held}, scheduled runs in ${whole(high.seconds)} s: ${whole(high.runs)}; with ${whole(low.population)} at rest, in ${whole(low.seconds)} s: ${whole(low.runs)}. The ${whole(added)} added account for ${did.join(", ") || "the difference"}.${every} The brief has ${whole(population.count)}, all month.`,
      monthlyUsd,
    });
  }

  // One invocation that calls every thing: its cost is in the line above, and
  // whether it can run at all is a separate question the suite can only raise.
  const perThing = added > 0 ? (high.mostCalls - low.mostCalls) / added : 0;
  if (perThing >= 0.5) {
    const atScale = Math.round(low.mostCalls + perThing * (population.count - low.population));
    if (atScale > subrequestLimit) {
      findings.push({
        id: "calls-every-thing",
        severity: "medium",
        title: `One scheduled invocation makes a call for every one of the ${population.label}`,
        evidence: `${held}, the most calls made from one scheduled invocation was ${whole(high.mostCalls)}; with ${whole(low.population)} at rest it was ${whole(low.mostCalls)}. At ${whole(population.count)} that is about ${whole(atScale)}, and an invocation may make ${whole(subrequestLimit)}. A build that stops short of the limit and carries on in another invocation would look the same with this few, so this is a question to read the source for, not a failure.`,
      });
    }
  }
  return findings;
}

function fmtSeconds(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds * 10) / 10} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} minutes`;
  return `${Math.round(seconds / 360) / 10} hours`;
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
