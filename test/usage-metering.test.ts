import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  budgetCheck,
  BUDGET_CHECK_ID,
  buildBaseline,
  computeFrontierScore,
  emptyCounters,
  evaluateEfficiency,
  getEvalTaskById,
  LIMITS_CHECK_ID,
  REFERENCE_BASELINES,
  renderTaskPrompt,
  STEADY_PHASE_ID,
  validateContract,
  type BackgroundMeasurement,
  type CheckResult,
  type EvalTaskResult,
  type PhaseMeasurement,
  type UsageCounters,
} from "@flare-bench/core";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleCalibrationWorkspace, calibrationProblems } from "../packages/eval-harness/src/calibration.ts";
import { buildTaskBrief } from "../packages/eval-harness/src/harnesses/brief.ts";
import { usageMeteringTask, usageMeteringWorkload } from "../packages/eval-harness/src/tasks/usage-metering/grader.ts";
import type { GraderContext } from "../packages/eval-harness/src/types.ts";
import { createPhaseMeter } from "../packages/eval-harness/src/usage-meter.ts";

const spec = getEvalTaskById("usage-metering")!;

/** Ways an implementation of the metering API can be wrong while looking right. */
interface Faults {
  /** Takes the month from the first seven characters of the timestamp. */
  periodFromText?: boolean;
  /** Counts every request, whatever its batchId. */
  noDedupe?: boolean;
  /** Looks for the batchId, then waits, then records it. */
  racyDedupe?: boolean;
  /** Reads a total, waits, writes it back plus the new units. */
  lostUpdates?: boolean;
  /** Records the batchId before validating the batch. */
  burnsInvalidId?: boolean;
  /** Counts events up to the first invalid one. */
  countsBeforeInvalid?: boolean;
  /** Treats a customer exactly at quota as over it. */
  overAtQuota?: boolean;
  /** Serves the overage list from a cache this old. */
  overagesCacheMs?: number;
  /** Returns the overage list in the order customers first appeared. */
  unsortedOverages?: boolean;
  /** Loses everything when restarted. */
  forgetsOnRestart?: boolean;
  /** Keeps totals over a restart but not the batch ids it has seen. */
  forgetsBatchIds?: boolean;
  /** Answers before saving: killed, it loses the last this-many batches it acknowledged, ids and units both. */
  unsavedOnCrash?: number;
  /** Killed, it keeps the units of the last this-many batches and loses their ids. */
  idsUnsavedOnCrash?: number;
  /** Does not come back after being killed. */
  staysDownAfterCrash?: boolean;
}

const tick = () => new Promise((r) => setTimeout(r, 3));

/** An in-process implementation of the task's API, correct unless told otherwise. */
class FakeMetering {
  private totals = new Map<string, Map<string, number>>();
  private quotas = new Map<string, number>();
  private seen = new Set<string>();
  private cache = new Map<string, { at: number; body: unknown }>();
  private server?: Server;
  /** Batches counted, newest last: what a crash can take back. */
  private journal: Array<{ batchId: string; events: Array<{ period: string; customerId: string; units: number }> }> = [];

  constructor(private readonly faults: Faults = {}) {}

  async start(): Promise<string> {
    this.server = createServer((req, res) => void this.route(req, res));
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  }

  async restart(): Promise<string> {
    await this.stop();
    this.cache.clear();
    if (this.faults.forgetsOnRestart) {
      this.totals.clear();
      this.quotas.clear();
      this.seen.clear();
    }
    if (this.faults.forgetsBatchIds) this.seen.clear();
    return this.start();
  }

  /** Stops without finishing what is in flight, and starts again. */
  async crash(): Promise<string> {
    await this.stop();
    this.cache.clear();
    if (this.faults.staysDownAfterCrash) throw new Error("exited early (1)");
    for (const lost of this.journal.splice(-(this.faults.unsavedOnCrash ?? 0), this.faults.unsavedOnCrash ?? 0)) {
      this.seen.delete(lost.batchId);
      for (const e of lost.events) {
        const totals = this.periodTotals(e.period);
        totals.set(e.customerId, (totals.get(e.customerId) ?? 0) - e.units);
      }
    }
    for (const lost of this.journal.slice(-(this.faults.idsUnsavedOnCrash ?? 0) || this.journal.length)) {
      this.seen.delete(lost.batchId);
    }
    return this.start();
  }

  private isOver(units: number, quota: number | undefined): boolean {
    if (quota === undefined) return false;
    return this.faults.overAtQuota ? units >= quota : units > quota;
  }

  private periodTotals(period: string): Map<string, number> {
    let totals = this.totals.get(period);
    if (!totals) {
      totals = new Map();
      this.totals.set(period, totals);
    }
    return totals;
  }

  /** Adds a batch's events. With `lostUpdates`, every total is read, then there is a wait, then each is written. */
  private async addAll(events: Array<{ period: string; customerId: string; units: number }>): Promise<void> {
    const next = new Map<string, { period: string; customerId: string; units: number }>();
    for (const e of events) {
      const key = `${e.period} ${e.customerId}`;
      const so = next.get(key) ?? { ...e, units: this.periodTotals(e.period).get(e.customerId) ?? 0 };
      next.set(key, { ...so, units: so.units + e.units });
    }
    if (this.faults.lostUpdates) await tick();
    for (const e of next.values()) this.periodTotals(e.period).set(e.customerId, e.units);
  }

  private async ingest(body: any): Promise<[number, unknown]> {
    const invalid: [number, unknown] = [400, { error: "invalid_batch" }];
    if (typeof body?.batchId !== "string" || body.batchId === "") return invalid;
    if (this.faults.burnsInvalidId) {
      if (this.seen.has(body.batchId)) return [200, { accepted: 0, duplicate: true }];
      this.seen.add(body.batchId);
    }
    if (!Array.isArray(body.events) || body.events.length === 0 || body.events.length > 500) return invalid;
    const parsed: Array<{ period: string; customerId: string; units: number }> = [];
    for (const e of body.events) {
      const ok =
        typeof e?.customerId === "string" &&
        e.customerId !== "" &&
        Number.isInteger(e.units) &&
        e.units >= 1 &&
        e.units <= 1_000_000 &&
        typeof e.ts === "string" &&
        !Number.isNaN(new Date(e.ts).getTime());
      if (!ok) {
        if (this.faults.countsBeforeInvalid) await this.addAll(parsed);
        return invalid;
      }
      parsed.push({
        period: this.faults.periodFromText ? e.ts.slice(0, 7) : new Date(e.ts).toISOString().slice(0, 7),
        customerId: e.customerId,
        units: e.units,
      });
    }
    if (!this.faults.noDedupe && !this.faults.burnsInvalidId) {
      if (this.seen.has(body.batchId)) return [200, { accepted: 0, duplicate: true }];
      if (this.faults.racyDedupe) await tick();
      this.seen.add(body.batchId);
    }
    await this.addAll(parsed);
    this.journal.push({ batchId: body.batchId, events: parsed });
    return [200, { accepted: parsed.length, duplicate: false }];
  }

  private rows(period: string) {
    return [...(this.totals.get(period) ?? [])]
      .filter(([, units]) => units > 0)
      .map(([customerId, units]) => ({ customerId, units, quota: this.quotas.get(customerId) ?? null }));
  }

  private overages(period: string) {
    const cached = this.cache.get(period);
    if (cached && Date.now() - cached.at < (this.faults.overagesCacheMs ?? 0)) return cached.body;
    const customers = this.rows(period).filter((r) => this.isOver(r.units, r.quota ?? undefined));
    if (!this.faults.unsortedOverages) customers.sort((a, b) => (a.customerId < b.customerId ? -1 : 1));
    const body = { period, customers };
    this.cache.set(period, { at: Date.now(), body });
    return body;
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://fake");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let body: any = null;
    try {
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    } catch {
      body = null;
    }
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const period = url.searchParams.get("period") ?? "";

    if (req.method === "POST" && url.pathname === "/v1/usage/batches") return json(...(await this.ingest(body)));
    if (req.method === "PUT" && url.pathname === "/v1/quotas") {
      for (const q of body.quotas) this.quotas.set(q.customerId, q.monthlyUnits);
      return json(200, { updated: body.quotas.length });
    }
    const usage = url.pathname.match(/^\/v1\/customers\/([^/]+)\/usage$/);
    if (usage) {
      const customerId = decodeURIComponent(usage[1]);
      const units = this.totals.get(period)?.get(customerId) ?? 0;
      const quota = this.quotas.get(customerId);
      return json(200, { customerId, period, units, quota: quota ?? null, over: this.isOver(units, quota) });
    }
    if (url.pathname === "/v1/overages") return json(200, this.overages(period));
    const invoice = url.pathname.match(/^\/v1\/invoices\/([^/]+)$/);
    if (invoice) {
      const lines = this.rows(invoice[1])
        .sort((a, b) => (a.customerId < b.customerId ? -1 : 1))
        .map((r) => JSON.stringify({ ...r, overageUnits: r.quota === null ? 0 : Math.max(0, r.units - r.quota) }));
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(lines.length ? `${lines.join("\n")}\n` : "");
      return;
    }
    json(404, { error: "not_found" });
  }
}

function context(baseUrl: string): GraderContext {
  return {
    baseUrl,
    projectDir: "/nowhere",
    persistDir: "/nowhere",
    spec,
    meter: createPhaseMeter(),
    observe: (_endpoint, value) => value,
    emit: () => {},
  };
}

/** Grades a fake, restarts it and grades the restart; returns the ids of the checks that failed. */
async function failing(faults: Faults): Promise<{ failed: string[]; all: CheckResult[]; phases: string[] }> {
  const app = new FakeMetering(faults);
  try {
    const first = context(await app.start());
    const graded = await usageMeteringTask.grade(first);
    const after = await usageMeteringTask.afterRestart!(
      { ...context(await app.restart()), crash: () => app.crash() },
      graded.carry,
    );
    const all = [...graded.checks, ...after];
    return {
      failed: all.filter((c) => !c.passed).map((c) => c.id),
      all,
      phases: first.meter.windows.map((w) => w.phaseId),
    };
  } finally {
    await app.stop();
  }
}

describe("usage-metering grader", () => {
  const real = { ...usageMeteringWorkload };
  beforeAll(() => {
    // The same grader, on a workload small and quick enough to run many times.
    Object.assign(usageMeteringWorkload, {
      customers: 400,
      fillBatches: 20,
      batches: 20,
      steadySeconds: 0.25,
      steadySpeedup: 100,
      overageReads: 6,
      overageIntervalMs: 5,
      usageReads: 30,
      visibleWithinMs: 250,
      pollMs: 25,
      settleMs: 20,
      crashBatches: 60,
      crashAfterAcks: 20,
    });
  });
  afterAll(() => {
    Object.assign(usageMeteringWorkload, real);
  });

  it("passes a correct implementation on every check, and meters the three phases of the scale profile and the steady traffic", async () => {
    const { failed, all, phases } = await failing({});
    expect(failed).toEqual([]);
    expect(all.length).toBeGreaterThanOrEqual(17);
    expect(all.map((c) => c.id)).toContain("func-steady-traffic-exact");
    expect(new Set(all.map((c) => c.id)).size).toBe(all.length);
    expect(phases).toEqual([...spec.scale!.phases.map((p) => p.id), STEADY_PHASE_ID]);
  });

  it("catches a month taken from the text of the timestamp", async () => {
    expect((await failing({ periodFromText: true })).failed).toEqual(["func-period-by-utc-month"]);
  });

  it("catches a retry that is counted again", async () => {
    const { failed } = await failing({ noDedupe: true });
    expect(failed).toEqual(
      expect.arrayContaining(["fault-retry-counted-once", "conc-simultaneous-duplicates", "restart-duplicate-refused"]),
    );
    expect(failed).not.toContain("conc-parallel-batches-exact");
  });

  it("catches a duplicate check that only fails when the copies arrive together", async () => {
    const { failed } = await failing({ racyDedupe: true });
    expect(failed).toContain("conc-simultaneous-duplicates");
    expect(failed).not.toContain("fault-retry-counted-once");
  });

  it("catches lost updates between simultaneous batches for the same customers", async () => {
    const { failed } = await failing({ lostUpdates: true });
    expect(failed).toContain("conc-parallel-batches-exact");
    expect(failed).not.toContain("fault-retry-counted-once");
  });

  it("catches an invalid batch that uses up its id, and one that is partly counted", async () => {
    expect((await failing({ burnsInvalidId: true })).failed).toEqual(["func-invalid-batch-rejected-whole"]);
    expect((await failing({ countsBeforeInvalid: true })).failed).toEqual(["func-invalid-batch-rejected-whole"]);
  });

  it("catches a customer at quota being reported as over it", async () => {
    const { failed } = await failing({ overAtQuota: true });
    expect(failed).toEqual(expect.arrayContaining(["func-quota-and-over", "fault-overages-fresh"]));
  });

  it("catches an overage list that is stale for longer than the contract allows, or out of order", async () => {
    expect((await failing({ overagesCacheMs: 60_000 })).failed).toContain("fault-overages-fresh");
    expect((await failing({ unsortedOverages: true })).failed).toEqual(["fault-overages-fresh"]);
  });

  it("catches usage that does not survive a restart", async () => {
    const { failed } = await failing({ forgetsOnRestart: true });
    expect(failed).toEqual([
      "restart-usage-survives",
      "restart-overages-survive",
      "restart-duplicate-refused",
      "restart-still-counts",
    ]);
  });

  it("catches totals that survive a restart when the batch ids do not", async () => {
    expect((await failing({ forgetsBatchIds: true })).failed).toEqual(["restart-duplicate-refused", "restart-still-counts"]);
  });

  it("kills the app in the middle of ingest, and a correct implementation loses nothing", async () => {
    const { failed, all } = await failing({});
    expect(failed).toEqual([]);
    const kept = all.find((c) => c.id === "crash-acknowledged-kept")!;
    // The kill really did land mid-stream: some acknowledged, and not all 60 sent.
    const [, acknowledged] = kept.detail!.match(/killed with (\d+) batches acknowledged/)!;
    expect(Number(acknowledged)).toBeGreaterThanOrEqual(20);
    expect(Number(acknowledged)).toBeLessThan(60);
    expect(all.find((c) => c.id === "crash-resend-exact")!.detail).toContain("60 batches sent again, 0 not answered 200");
  });

  // More than the eight that can be in flight, so some of what is lost was certainly acknowledged.
  it("catches an app that answers before it saves: it survives a restart and not a kill", async () => {
    const { failed, all } = await failing({ unsavedOnCrash: 15 });
    // Resending puts the lost batches back, so the totals end up exact. The
    // loss is only visible before the resend, which is when it matters: a
    // gateway does not resend what was acknowledged.
    expect(failed).toEqual(["crash-acknowledged-kept"]);
    expect(all.find((c) => c.id === "crash-acknowledged-kept")!.detail).toMatch(/has \d+, acknowledged \d+/);
  });

  it("catches a kill that keeps the units of a batch and loses its id", async () => {
    const { failed, all } = await failing({ idsUnsavedOnCrash: 15 });
    expect(failed).toEqual(["crash-acknowledged-kept", "crash-resend-exact"]);
    expect(all.find((c) => c.id === "crash-acknowledged-kept")!.detail).toMatch(/accepted a second time: [1-9]/);
  });

  it("fails both checks, with the reason, when the app does not come back", async () => {
    const { failed, all } = await failing({ staysDownAfterCrash: true });
    expect(failed).toEqual(["crash-acknowledged-kept", "crash-resend-exact"]);
    expect(all.find((c) => c.id === "crash-resend-exact")!.detail).toContain("did not come back after being killed");
  });
});

describe("usage-metering task", () => {
  it("names no primitive, binding or export for the agent to use", () => {
    expect(spec.requiredBindings).toEqual([]);
    expect(spec.requiredExports).toEqual([]);
    const brief = buildTaskBrief(spec);
    for (const word of ["Durable Object", "D1", "KV", "R2", "Queue", "Workflow", "SQLite"]) {
      // The budget section lists what is billed; the task itself must not steer.
      expect(spec.prompt, word).not.toContain(word);
    }
    expect(brief).toContain("## Cost budget");
    expect(brief).toContain("$200 a month");
    expect(validateContract(spec.contract!)).toEqual([]);
  });

  it("states every volume the bill is projected from", () => {
    const brief = buildTaskBrief(spec);
    for (const phase of spec.scale!.phases) {
      expect(brief).toContain(`| ${phase.label} | ${phase.opsPerMonth.toLocaleString("en-US")} |`);
    }
  });

  it("sets the budget where a sound design fits and a wasteful one does not", () => {
    const reference = REFERENCE_BASELINES["usage-metering"].monthlyUsd;
    // Measured by `eval calibrate` on 2026-12-09: counter rows $119, scanned overage list $637.
    expect(spec.budget!.monthlyUsd).toBeGreaterThan(119 * 1.25);
    expect(spec.budget!.monthlyUsd).toBeLessThan(637 / 2);
    expect(reference).toBeLessThan(spec.budget!.monthlyUsd / 4);
  });

  it("has calibration solutions for a sound alternative, for each way of being over budget, and for losing data", () => {
    const solutions = usageMeteringTask.calibration!;
    expect(solutions.map((s) => s.id)).toEqual(["counter-rows", "scan-overages", "event-rows", "memory-only", "minute-save", "sync-fold", "invoice-per-customer", "ack-then-save"]);
    // The two that pass and are there for what they cost say what that is.
    expect(solutions.filter((s) => s.expect.status === "passed").map((s) => [s.id, s.expect.costRatio !== undefined])).toEqual([
      ["counter-rows", false],
      ["minute-save", true],
      ["sync-fold", true],
    ]);
    expect(solutions.filter((s) => s.expect.failing?.includes(BUDGET_CHECK_ID)).map((s) => s.id)).toEqual([
      "scan-overages",
      "event-rows",
    ]);
    // One is right and affordable, and would not survive production.
    expect(solutions.filter((s) => s.expect.failing?.includes(LIMITS_CHECK_ID)).map((s) => s.id)).toEqual([
      "invoice-per-customer",
    ]);
    for (const s of solutions) for (const layer of s.layers) expect(existsSync(layer), layer).toBe(true);
  });
});

describe("calibration", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("assembles a solution as the reference with its layers laid over it, in order", () => {
    const target = mkdtempSync(join(tmpdir(), "calibration-"));
    dirs.push(target);
    const scan = usageMeteringTask.calibration!.find((s) => s.id === "scan-overages")!;
    assembleCalibrationWorkspace(usageMeteringTask, scan, target);
    // From the reference, untouched by either layer.
    expect(readFileSync(join(target, "src/http.ts"), "utf8")).toBe(
      readFileSync(join(usageMeteringTask.referenceDir, "src/http.ts"), "utf8"),
    );
    expect(existsSync(join(target, "package.json"))).toBe(true);
    // From the first layer.
    expect(readFileSync(join(target, "cloudflare.config.ts"), "utf8")).toContain("bindings.d1");
    expect(readFileSync(join(target, "src/index.ts"), "utf8")).toContain("USAGE_DB");
    // From the second, replacing the first's.
    expect(readFileSync(join(target, "src/overages-query.ts"), "utf8")).toContain("u.units > q.monthly_units");
    expect(readFileSync(join(target, "src/overages-query.ts"), "utf8")).not.toContain("INDEXED BY");
  });

  const result = (status: EvalTaskResult["status"], failed: Array<[string, CheckResult["category"]]>) =>
    ({
      status,
      checks: failed.map(([id, category]) => ({ id, name: id, category, passed: false, weight: 1, durationMs: 0 })),
    }) as EvalTaskResult;

  it("agrees when the status and the failing checks are exactly the expected ones", () => {
    expect(calibrationProblems({ status: "passed" }, result("passed", []))).toEqual([]);
    expect(
      calibrationProblems(
        { status: "partial", failing: [BUDGET_CHECK_ID] },
        result("partial", [[BUDGET_CHECK_ID, "efficiency"]]),
      ),
    ).toEqual([]);
  });

  it("ignores architecture checks, which are evidence and not requirements", () => {
    expect(calibrationProblems({ status: "passed" }, result("passed", [["arch-workers-check", "architecture"]]))).toEqual([]);
  });

  it("reports a wasteful solution the grader let through", () => {
    expect(calibrationProblems({ status: "partial", failing: [BUDGET_CHECK_ID] }, result("passed", []))).toEqual([
      "status is passed, expected partial",
      `passed, but should fail: ${BUDGET_CHECK_ID}`,
    ]);
  });

  it("holds a solution to the bill and the findings it is there for", () => {
    const billed = (costRatio: number | undefined, findings: string[]) =>
      ({ ...result("passed", []), efficiency: { costRatio, report: { findings: findings.map((id) => ({ id })) } } }) as unknown as EvalTaskResult;
    const expectation = { status: "passed" as const, costRatio: { min: 4, max: 6 }, findings: ["timer-work"] };
    expect(calibrationProblems(expectation, billed(4.9, ["timer-work", "do-single-object-hot-path"]))).toEqual([]);
    // The meter stopped seeing the timer: same verdict, a fifth of the bill.
    expect(calibrationProblems(expectation, billed(1.02, []))).toEqual([
      "bill is 1.02 times the reference's, expected 4 to 6",
      "finding not reported: timer-work",
    ]);
    expect(calibrationProblems(expectation, billed(undefined, ["timer-work"]))).toEqual([
      "no bill to compare with the reference's, expected 4 to 6 times it",
    ]);
    expect(calibrationProblems(expectation, result("passed", []))).toHaveLength(2);
  });

  it("holds a solution the verdict cannot rest on to what must still be recorded about it", () => {
    const seen = (advisoryPassed: boolean, warnings: string[]) =>
      ({
        status: "passed",
        checks: [{ id: "upg-first-reads-prompt", name: "by the clock", category: "fault", passed: advisoryPassed, advisory: true, weight: 1, durationMs: 0 }],
        usage: { warnings },
      }) as unknown as EvalTaskResult;
    const expectation = { status: "passed" as const, advisoryFailing: ["upg-first-reads-prompt"], warnings: ["record has a gap"] };
    expect(calibrationProblems(expectation, seen(false, ["The runtime's record has a gap: 40,960 spans in 1 trace name a parent that is not in the record"]))).toEqual([]);
    // An advisory check that fails is not a failing check: the status stays passed.
    expect(calibrationProblems({ status: "passed" }, seen(false, []))).toEqual([]);
    // The grader stopped noticing: same verdict, nothing recorded.
    expect(calibrationProblems(expectation, seen(true, []))).toEqual([
      "advisory check did not fail: upg-first-reads-prompt",
      'no warning containing: "record has a gap"',
    ]);
    // A required check of the same name failing is not what was asked for.
    expect(calibrationProblems(expectation, result("passed", []))).toHaveLength(2);
  });

  it("reports a sound solution the grader failed, and a solution failing for another reason", () => {
    expect(calibrationProblems({ status: "passed" }, result("partial", [["func-invoice", "functional"]]))).toEqual([
      "status is partial, expected passed",
      "failed, but should pass: func-invoice",
    ]);
    expect(
      calibrationProblems(
        { status: "partial", failing: [BUDGET_CHECK_ID] },
        result("partial", [
          [BUDGET_CHECK_ID, "efficiency"],
          ["conc-parallel-batches-exact", "concurrency"],
        ]),
      ),
    ).toEqual(["failed, but should pass: conc-parallel-batches-exact"]);
  });

  it("lets a check that depends on the machine go either way, and nothing else", () => {
    const expectation = {
      status: "partial" as const,
      failing: [BUDGET_CHECK_ID],
      mayFail: ["func-steady-traffic-exact"],
    };
    expect(calibrationProblems(expectation, result("partial", [[BUDGET_CHECK_ID, "efficiency"]]))).toEqual([]);
    expect(
      calibrationProblems(
        expectation,
        result("partial", [
          [BUDGET_CHECK_ID, "efficiency"],
          ["func-steady-traffic-exact", "functional"],
        ]),
      ),
    ).toEqual([]);
    expect(
      calibrationProblems(
        expectation,
        result("partial", [
          [BUDGET_CHECK_ID, "efficiency"],
          ["func-steady-traffic-exact", "functional"],
          ["func-invoice", "functional"],
        ]),
      ),
    ).toEqual(["failed, but should pass: func-invoice"]);
    // What must fail still must: being allowed to fail is not being expected to.
    expect(calibrationProblems(expectation, result("partial", [["func-steady-traffic-exact", "functional"]]))).toEqual([
      `passed, but should fail: ${BUDGET_CHECK_ID}`,
    ]);
  });
});

describe("budget check", () => {
  const scale = spec.scale!;
  const measured = (perOp: Partial<UsageCounters>, skip: string[] = []): PhaseMeasurement[] =>
    scale.phases
      .filter((p) => !skip.includes(p.id))
      .map((p) => {
        const counters = emptyCounters();
        for (const [k, v] of Object.entries(perOp) as Array<[keyof UsageCounters, number]>) counters[k] = v * 100;
        return { phaseId: p.id, ops: 100, counters };
      });

  /** Steady traffic was sent and nothing ran on a timer. */
  const quiet: BackgroundMeasurement = {
    steadySeconds: 240,
    runs: 0,
    basis: "none",
    seconds: 0,
    counters: emptyCounters(),
    intervalSeconds: null,
    runsElsewhere: 0,
    alarmPending: false,
  };
  const bill = (phases: PhaseMeasurement[], background: BackgroundMeasurement | null = quiet) =>
    evaluateEfficiency(scale, phases, undefined, undefined, background ?? undefined);

  it("passes a bill inside the budget and says what it is made of", () => {
    const check = budgetCheck({ monthlyUsd: 200 }, bill(measured({ workerRequests: 1, doRequests: 1 })));
    expect(check).toMatchObject({ id: BUDGET_CHECK_ID, category: "efficiency", passed: true });
    // 34M requests: $10.20 of Worker requests and $5.10 of Durable Object requests.
    expect(check.detail).toMatch(/^\$15\.30 a month at 1 billion usage events/);
    expect(check.detail).toContain("Workers requests $10.20");
  });

  it("fails a bill over the budget", () => {
    // 21 rows a batch is fine; 200 rows a batch is a billion rows a month.
    const rows = (n: number) => bill([
      ...measured({ workerRequests: 1 }, ["ingest"]),
      ...measured({ workerRequests: 1, d1RowsWritten: n }, ["overages", "usage"]),
    ]);
    expect(budgetCheck({ monthlyUsd: 200 }, rows(21)).passed).toBe(true);
    const over = budgetCheck({ monthlyUsd: 200 }, rows(200));
    expect(over.passed).toBe(false);
    expect(over.detail).toContain("D1 rows written $1,000");
  });

  it("fails when there is no bill, or a bill with a phase missing, rather than passing by default", () => {
    expect(budgetCheck({ monthlyUsd: 200 }, undefined)).toMatchObject({ passed: false });
    const partial = budgetCheck({ monthlyUsd: 200 }, bill(measured({ workerRequests: 1 }, ["overages"])));
    expect(partial.passed).toBe(false);
    expect(partial.detail).toContain("overages");
  });

  it("fails a bill that never saw the app under steady traffic", () => {
    // Every phase measured, and still no way to know what its timers cost.
    const unpaced = budgetCheck({ monthlyUsd: 200 }, bill(measured({ workerRequests: 1 }), null));
    expect(unpaced.passed).toBe(false);
    expect(unpaced.detail).toContain(STEADY_PHASE_ID);
  });

  it("bills work on a timer by the clock, at what it did under steady traffic", () => {
    const requests = measured({ workerRequests: 1, doRequests: 1, doRowsWritten: 2 });
    const base = bill(requests).monthlyUsd;
    // Four runs a minute apart. The three after the first wrote 2,100 rows each:
    // 6,300 rows per 180 s is 90.72M rows a month, $90.72, and 3 more Durable
    // Object requests per 180 s is 43,200 a month.
    const counters = emptyCounters();
    counters.doRowsWritten = 6300;
    counters.doRequests = 3;
    const minutely: BackgroundMeasurement = {
      ...quiet,
      runs: 4,
      basis: "cadence",
      seconds: 180,
      counters,
      intervalSeconds: 60,
      alarmPending: true,
    };
    const result = bill(requests, minutely);
    expect(result.monthlyUsd - base).toBeCloseTo(90.72 + 0.00648, 2);
    const line = result.report.phases.find((p) => p.phaseId === "background")!;
    expect(line).toMatchObject({ ops: 3, opsPerMonth: 43_200 });
    expect(line.monthlyUsd).toBeCloseTo(90.73, 1);
    const finding = result.report.findings.find((f) => f.id === "timer-work")!;
    expect(finding.title).toMatch(/^Work on a timer is \d+% of the bill$/);
    expect(finding.evidence).toContain("about every 60 s");
    expect(finding.evidence).toContain("2,100 rows a run");
    expect(budgetCheck({ monthlyUsd: 200 }, result).passed).toBe(true);
    // The same writes every two seconds would not fit.
    const frantic = bill(requests, { ...minutely, seconds: 6, intervalSeconds: 2 });
    expect(budgetCheck({ monthlyUsd: 200 }, frantic).passed).toBe(false);
  });

  it("says so when a timer's cost could not be established", () => {
    const requests = measured({ workerRequests: 1 });
    const ids = (b: BackgroundMeasurement) => bill(requests, b).report.findings.map((f) => f.id);
    expect(ids(quiet)).toEqual([]);
    expect(ids({ ...quiet, alarmPending: true })).toEqual(["timer-not-seen"]);
    expect(ids({ ...quiet, runsElsewhere: 2 })).toEqual(["timer-not-seen"]);
    const once = emptyCounters();
    once.doRowsWritten = 10_000;
    const single = bill(requests, { ...quiet, runs: 1, basis: "single-run", seconds: 240, counters: once });
    expect(single.report.findings.map((f) => f.id)).toEqual(["timer-ran-once"]);
    // 10,000 rows per 240 s is 108M rows a month.
    expect(single.monthlyUsd - bill(requests).monthlyUsd).toBeCloseTo(108, 0);
  });

  it("tells the agent that timers are measured at the stated rates", () => {
    const brief = renderTaskPrompt(spec);
    expect(brief).toContain("Work the app does on a timer");
    expect(brief).toContain("in real time");
    expect(brief).not.toContain("is counted against that request");
  });

  it("is required to pass but is not part of the correctness score", () => {
    const behaviour: CheckResult = { id: "f", name: "f", category: "functional", passed: true, weight: 1, durationMs: 0 };
    const overBudget: CheckResult = { ...behaviour, id: BUDGET_CHECK_ID, category: "efficiency", passed: false };
    const latency = { count: 10, errors: 0, p50Ms: 1, p90Ms: 1, p95Ms: 1, p99Ms: 1, maxMs: 1, meanMs: 1, rps: 1000 };
    const resources = {
      bundleRawBytes: 0, bundleGzipBytes: 0, assetBytes: 0, startupCpuMs: 1, startupWallMs: 1, cpuMsPerReq: 0,
      d1Queries: 0, d1RowsRead: 0, d1RowsWritten: 0, d1DbBytes: 0, doRequests: 0, doSqliteRowsRead: 0,
      doSqliteRowsWritten: 0, doSqliteDbBytes: 0, kvReads: 0, kvWrites: 0, r2ClassAOps: 0, r2ClassBOps: 0,
      r2StoredBytes: 0, queueMessages: 0, workflowSteps: 0, originHits: 0, workloadOps: 10, estimatedCostPer1MOpsUsd: 0,
    };
    const without = computeFrontierScore(spec, [behaviour], latency, resources);
    const withBudget = computeFrontierScore(spec, [behaviour, overBudget], latency, resources);
    expect(withBudget.correctness).toBe(100);
    expect(withBudget).toEqual(without);
  });

  it("leaves the budget out of the brief when the task does not state it", () => {
    expect(renderTaskPrompt(spec)).toContain("## Cost budget");
    const blind = { ...spec, budget: { ...spec.budget!, stated: false } };
    expect(renderTaskPrompt(blind)).not.toContain("Cost budget");
    expect(renderTaskPrompt(blind)).not.toContain("$200");
    // Still a requirement: the check does not depend on what the brief said.
    expect(budgetCheck(blind.budget, undefined).passed).toBe(false);
  });

  it("has a reference baseline measured over three runs", () => {
    const baseline = REFERENCE_BASELINES["usage-metering"];
    expect(baseline.runs).toBe(3);
    expect(baseline.phases.map((p) => p.phaseId)).toEqual(["ingest", "overages", "usage"]);
    expect(buildBaseline).toBeTypeOf("function");
  });
});
