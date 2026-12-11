import { writeFileSync } from "node:fs";
import {
  attributeSpansToPhases,
  auditPeakThroughput,
  auditPlatformLimits,
  hasLargeGap,
  incompleteNote,
  emptyCounters,
  findCeilingInvocations,
  measureBackground,
  measureStanding,
  recoverDroppedWrites,
  splitScheduled,
  storageOp,
  STEADY_PHASE_ID,
  usageFromSpans,
  withoutIntrospection,
  type MeasuredUsage,
  type ObservedSpan,
  type PeakAuditOptions,
  type PeakWindow,
  type PhaseMeasurement,
  type PhaseWindow,
  type StandingWindow,
  type UsageCounters,
} from "@flare-bench/core";
import { readLoneObjects, readSqliteChanges } from "./sqlite-witness.ts";

/**
 * Client for the Local Explorer API that the Cloudflare Vite plugin serves
 * beside every locally running Worker (`/cdn-cgi/local/explorer/api`). The
 * harness uses it to read the runtime's own record of what the app did.
 */
export class LocalExplorer {
  readonly apiBase: string;

  constructor(baseUrl: string) {
    this.apiBase = `${baseUrl.replace(/\/$/, "")}/cdn-cgi/local/explorer/api`;
  }

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.apiBase}${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as {
      success?: boolean;
      result?: T;
      errors?: unknown[];
    } | null;
    if (!res.ok || !body || body.success === false) {
      throw new Error(
        `Local explorer ${path} failed (${res.status}): ${JSON.stringify(body?.errors ?? body).slice(0, 300)}`,
      );
    }
    return body.result as T;
  }

  /** True when the runtime exposes the observability store. */
  async available(): Promise<boolean> {
    try {
      await this.query("SELECT 1 AS ok");
      return true;
    } catch {
      return false;
    }
  }

  async clear(): Promise<void> {
    await this.call("/local/observability/clear", { method: "POST" });
  }

  /** Read-only SQL over the `spans` and `logs` tables (10,000 rows per call). */
  async query(sql: string): Promise<Record<string, unknown>[]> {
    const result = await this.call<{ columns: string[]; rows: unknown[][] }>(
      "/local/observability/query",
      { method: "POST", body: JSON.stringify({ sql }) },
    );
    return result.rows.map((row) =>
      Object.fromEntries(result.columns.map((c, i) => [c, row[i]])),
    );
  }

  /** Every recorded span, paged under the store's per-query row cap. */
  async spans(pageSize = 5000): Promise<ObservedSpan[]> {
    const out: ObservedSpan[] = [];
    for (let offset = 0; ; offset += pageSize) {
      const rows = await this.query(
        `SELECT trace_id, span_id, parent_id, service, name, kind, start_ms, duration_ms, outcome, json(attributes) AS attributes
         FROM spans ORDER BY start_ms, span_id LIMIT ${pageSize} OFFSET ${offset}`,
      );
      for (const r of rows) {
        let attributes: Record<string, unknown> | null = null;
        if (typeof r.attributes === "string") {
          try {
            attributes = JSON.parse(r.attributes) as Record<string, unknown>;
          } catch {
            attributes = null;
          }
        }
        out.push({
          traceId: String(r.trace_id),
          spanId: String(r.span_id),
          parentId: r.parent_id == null ? null : String(r.parent_id),
          service: String(r.service ?? ""),
          name: String(r.name ?? ""),
          kind: String(r.kind ?? ""),
          startMs: Number(r.start_ms ?? 0),
          durationMs: Number(r.duration_ms ?? 0),
          outcome: String(r.outcome ?? ""),
          attributes,
        });
      }
      if (rows.length < pageSize) return out;
    }
  }

  async spanCount(): Promise<number> {
    const rows = await this.query("SELECT count(*) AS n FROM spans");
    return Number(rows[0]?.n ?? 0);
  }

  /** Waits until spans stop arriving: the runtime writes them in batches. */
  async settle(maxMs = 6000, quietMs = 400): Promise<number> {
    const deadline = Date.now() + maxMs;
    let last = await this.spanCount();
    let lastChange = Date.now();
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      const now = await this.spanCount();
      if (now !== last) {
        last = now;
        lastChange = Date.now();
      } else if (Date.now() - lastChange >= quietMs) {
        break;
      }
    }
    return last;
  }

  /** Console output per time window: bytes that Workers Logs would ingest. */
  async logBytesBetween(startMs: number, endMs: number): Promise<number> {
    const rows = await this.query(
      `SELECT coalesce(sum(length(message)), 0) AS bytes FROM logs WHERE ts_ms >= ${Math.floor(startMs)} AND ts_ms < ${Math.ceil(endMs)}`,
    );
    return Number(rows[0]?.bytes ?? 0);
  }

  /** Workflow bindings and the instances each has run. */
  async workflows(): Promise<WorkflowRuns[]> {
    const list = await this.call<Array<{ name: string }>>("/workflows").catch(() => []);
    const out: WorkflowRuns[] = [];
    for (const wf of list) {
      const instances = await this.call<Array<{ id: string; created_on: string }>>(
        `/workflows/${encodeURIComponent(wf.name)}/instances?per_page=100`,
      ).catch(() => []);
      const runs: WorkflowRuns["instances"] = [];
      for (const inst of instances) {
        const detail = await this.call<{
          step_count?: number;
          steps?: Array<{ attempts?: unknown[] }>;
        }>(
          `/workflows/${encodeURIComponent(wf.name)}/instances/${encodeURIComponent(inst.id)}`,
        ).catch(() => null);
        runs.push({
          id: inst.id,
          createdMs: Date.parse(inst.created_on),
          steps: detail?.step_count ?? detail?.steps?.length ?? 0,
        });
      }
      out.push({ name: wf.name, instances: runs });
    }
    return out;
  }
}

export interface WorkflowRuns {
  name: string;
  instances: Array<{ id: string; createdMs: number; steps: number }>;
}

/**
 * What a grader uses to bracket its workload. Each phase is a named class of
 * operation (the task's `ScaleProfile` says how often it happens in a month);
 * everything outside a phase — setup, correctness probes — is metered but kept
 * apart so it does not distort per-operation cost.
 */
export interface PhaseMeter {
  phase<T>(phaseId: string, ops: number, run: () => Promise<T>): Promise<T>;
  /** Opens a phase now; call the returned function with the operation count to close it. */
  begin(phaseId: string): (ops: number) => void;
  /** Completed phases, in the order they finished. */
  readonly windows: PhaseWindow[];
  /**
   * Opens a stretch of one of the task's stated peaks, run at `fraction` of
   * its rates in real time; call the returned function to close it, with
   * the share that was really achieved if the app could not be sent the
   * traffic as fast as intended. Run each peak at two fractions at least, so
   * that work done by the clock can be told from work done per request.
   * Nothing in a stretch is billed: keep the phases above outside it.
   */
  peak(peakId: string, fraction: number): (achieved?: number) => void;
  /** Completed peak stretches. */
  readonly peaks: PeakWindow[];
  /**
   * Holds still for a stretch in which `population` of the task's standing
   * things (`ScaleProfile.standing`) exist, at rest, and resolves when it is
   * over. The grader has made the things and asks nothing of them meanwhile;
   * what it goes on asking of anything else is not counted, only what
   * scheduled handlers do. Call it twice at least, with different numbers:
   * what the things added between the two did is what each one costs.
   *
   * It waits `settleMs` first, for whatever making the things set going,
   * and then until the clock is clear of the start of a minute, so that every
   * stretch of whole minutes has the same number of cron fires in it.
   */
  rest(population: number, options?: { seconds?: number; settleMs?: number }): Promise<void>;
  /** Completed stretches at rest. */
  readonly rests: StandingWindow[];
}

/** How near the start of a minute a stretch at rest may begin or end. A cron trigger fires on the minute. */
const MINUTE_MARGIN_MS = 2_000;

/** How long to wait so that a stretch beginning then is clear of a minute's start at both ends, if it is whole minutes long. */
export function waitForClearOfMinute(nowMs: number): number {
  const into = ((nowMs % 60_000) + 60_000) % 60_000;
  if (into < MINUTE_MARGIN_MS) return MINUTE_MARGIN_MS - into;
  if (into > 60_000 - MINUTE_MARGIN_MS) return 60_000 - into + MINUTE_MARGIN_MS;
  return 0;
}

export function createPhaseMeter(): PhaseMeter {
  const windows: PhaseWindow[] = [];
  const peaks: PeakWindow[] = [];
  const rests: StandingWindow[] = [];
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  return {
    windows,
    peaks,
    rests,
    async rest(population, { seconds = 60, settleMs = 5_000 } = {}) {
      await sleep(settleMs);
      await sleep(waitForClearOfMinute(Date.now()));
      const startMs = Date.now();
      await sleep(seconds * 1000);
      rests.push({ population, startMs, endMs: startMs + seconds * 1000 });
    },
    peak(peakId, fraction) {
      const startMs = Date.now();
      let closed = false;
      return (achieved) => {
        if (closed) return;
        closed = true;
        peaks.push({ peakId, fraction: achieved && achieved > 0 ? achieved : fraction, startMs, endMs: Date.now() + 1 });
      };
    },
    begin(phaseId) {
      const startMs = Date.now();
      let closed = false;
      return (ops) => {
        if (closed) return;
        closed = true;
        windows.push({ phaseId, ops, startMs, endMs: Date.now() + 1 });
      };
    },
    async phase(phaseId, ops, run) {
      const startMs = Date.now();
      try {
        return await run();
      } finally {
        // +1 so a trace that starts in the same millisecond the phase ends
        // still falls inside the half-open window.
        windows.push({ phaseId, ops, startMs, endMs: Date.now() + 1 });
      }
    },
  };
}

function addCounters(a: UsageCounters, b: UsageCounters): UsageCounters {
  const out = emptyCounters();
  for (const key of Object.keys(out) as (keyof UsageCounters)[]) {
    out[key] = a[key] + b[key];
  }
  // Shares and object counts are not additive; keep the larger.
  out.doBusiestShare = Math.max(a.doBusiestShare, b.doBusiestShare);
  out.doObjects = Math.max(a.doObjects, b.doObjects);
  return out;
}

/**
 * Reads the runtime's spans and turns them into per-phase usage.
 *
 * The numbers describe the code under test and are produced by the runtime
 * that code runs on, so a project that wanted to could tamper with them (the
 * explorer API is reachable from the Worker over loopback). They are evidence
 * for efficiency scoring, not a security boundary; the warnings flag the
 * detectable cases (missing requests, an emptied store).
 */
export async function collectUsage(
  explorer: LocalExplorer,
  windows: PhaseWindow[],
  peaks: { windows: PeakWindow[]; options?: PeakAuditOptions } = { windows: [] },
  rests: StandingWindow[] = [],
): Promise<MeasuredUsage> {
  const warnings: string[] = [];
  await explorer.settle();
  const recorded = withoutIntrospection(await explorer.spans());
  // Debugging aid: the raw spans behind a measurement, for when a counter
  // does not add up.
  const dumpPath = process.env.FLARE_BENCH_SPAN_DUMP;
  if (dumpPath) writeFileSync(dumpPath, JSON.stringify(recorded));

  // The runtime stops recording an invocation's storage operations past a
  // certain size, silently. SQLite's own count of changed rows is the second
  // witness. Asking for it starts any object that had been evicted, so it is
  // asked only when it can change the answer: an invocation at the ceiling,
  // or key-value puts, whose spans do not say how many keys they wrote.
  const needsWitness =
    findCeilingInvocations(recorded).length > 0 ||
    recorded.some((s) => storageOp(s.name) === "put" || storageOp(s.name) === "delete");
  const sqlite = needsWitness ? await readSqliteChanges(explorer.apiBase) : null;
  const { spans, report: ceiling } = recoverDroppedWrites(recorded, sqlite);
  warnings.push(...ceiling.warnings);
  const workflows = await explorer.workflows();
  const workflowServices = workflows.map((w) => w.name);
  // Asked only when it can change the answer: a peak was run, and some call
  // into an object was recorded without the object it went to.
  const unnamedCalls = recorded.some((s) => s.name === "durable_object_subrequest" && !s.attributes?.objectId);
  const loneObjects = peaks.windows.length > 0 && unnamedCalls ? await readLoneObjects(explorer.apiBase) : [];
  // With the spans, what the peak audit was given: enough to run it again on the dump.
  if (dumpPath) writeFileSync(`${dumpPath}.peaks.json`, JSON.stringify({ windows: peaks.windows, options: { ...peaks.options, workflowServices, loneObjects } }));
  const options = { workflowServices, ancestry: spans };

  // With steady traffic in the run, scheduled work is measured there and
  // billed by the clock; the phases keep only what requests did. Otherwise an
  // alarm that happens to fire during a phase is multiplied by that phase's
  // volume, whatever caused it.
  const steady = windows.find((w) => w.phaseId === STEADY_PHASE_ID);
  const background = steady ? measureBackground(spans, steady, options) : undefined;
  // Things at rest: what scheduled handlers did while nothing was asked.
  const standing = rests.length > 0 ? measureStanding(spans, rests, options) : undefined;
  const { phases, unattributed } = attributeSpansToPhases(
    steady ? splitScheduled(spans, options).foreground : spans,
    windows.filter((w) => w !== steady),
  );
  const whole = usageFromSpans(spans, options);

  const workflowUsage = (startMs: number, endMs: number) => {
    let instances = 0;
    let steps = 0;
    for (const wf of workflows) {
      for (const inst of wf.instances) {
        if (inst.createdMs >= startMs && inst.createdMs < endMs) {
          instances++;
          steps += inst.steps;
        }
      }
    }
    return { instances, steps };
  };

  const measurements: PhaseMeasurement[] = [];
  let phaseTotal = emptyCounters();
  for (const { window, spans: phaseSpans } of phases) {
    const usage = usageFromSpans(phaseSpans, options);
    const wf = workflowUsage(window.startMs, window.endMs);
    usage.counters.workflowInstances = wf.instances;
    usage.counters.workflowSteps = wf.steps;
    usage.counters.logBytes = await explorer.logBytesBetween(window.startMs, window.endMs);
    measurements.push({ phaseId: window.phaseId, ops: window.ops, counters: usage.counters });
    phaseTotal = addCounters(phaseTotal, usage.counters);

    // Every operation the grader drove reaches the app as a Worker request or
    // a WebSocket message. Fewer of those than operations means the store
    // lost spans or was emptied.
    const arrivals = usage.counters.workerRequests + usage.counters.doWsMessages;
    if (window.ops > 0 && arrivals < window.ops * 0.98) {
      warnings.push(
        `Phase "${window.phaseId}": ${arrivals} requests/messages recorded for ${window.ops} operations; spans are missing.`,
      );
    }
  }

  const allWf = workflowUsage(0, Number.MAX_SAFE_INTEGER);
  whole.counters.workflowInstances = allWf.instances;
  whole.counters.workflowSteps = allWf.steps;
  whole.counters.logBytes = await explorer.logBytesBetween(0, Number.MAX_SAFE_INTEGER);

  const outside = usageFromSpans(unattributed, options).counters;
  outside.workflowInstances = Math.max(0, allWf.instances - phaseTotal.workflowInstances);
  outside.workflowSteps = Math.max(0, allWf.steps - phaseTotal.workflowSteps);
  outside.logBytes = Math.max(0, whole.counters.logBytes - phaseTotal.logBytes);

  if (spans.length === 0) {
    warnings.push("The runtime recorded no spans; usage could not be measured.");
  }
  // Counted from what the runtime recorded: the limits are on calls, and a call that was made was recorded
  // unless the invocation that made it was too large for the record, which leaves spans with no parent.
  const limits = auditPlatformLimits(recorded, { workflowServices });
  if (hasLargeGap(limits)) {
    warnings.push(
      `The runtime's record has a gap: ${incompleteNote(limits)}. An invocation that makes thousands of calls a batch at a time is recorded only in part, so platform-limits cannot show that it stayed inside the limits.`,
    );
  }
  const unmapped = Object.entries(whole.unmapped);
  if (unmapped.length > 0) {
    warnings.push(
      `Unrecognised span types (not priced): ${unmapped.map(([k, n]) => `${k}×${n}`).join(", ")}`,
    );
  }

  return {
    source: "runtime-spans",
    phases: measurements,
    ...(background ? { background } : {}),
    ...(standing ? { standing } : {}),
    unattributed: outside,
    total: whole.counters,
    topQueries: whole.topQueries,
    unpriced: whole.unpriced,
    spans: recorded.length,
    ...(whole.inferredRequests > 0 ? { inferredRequests: whole.inferredRequests } : {}),
    ...(ceiling.invocations > 0 || ceiling.warnings.length > 0 ? { ceiling } : {}),
    limits,
    ...(peaks.windows.length > 0
      ? { peaks: auditPeakThroughput(recorded, peaks.windows, { ...peaks.options, workflowServices, loneObjects }) }
      : {}),
    warnings,
  };
}
