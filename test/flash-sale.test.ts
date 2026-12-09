import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getEvalTaskById,
  PEAK_CHECK_ID,
  renderTaskPrompt,
  STEADY_PHASE_ID,
  validateContract,
  type CheckResult,
  type PeakWindow,
} from "@flare-bench/core";
import { buildTaskBrief } from "../packages/eval-harness/src/harnesses/brief.ts";
import { flashSaleTask, flashSaleWorkload } from "../packages/eval-harness/src/tasks/flash-sale/grader.ts";
import type { GraderContext } from "../packages/eval-harness/src/types.ts";
import { createPhaseMeter } from "../packages/eval-harness/src/usage-meter.ts";

const spec = getEvalTaskById("flash-sale")!;

/** Ways an implementation of the drops API can be wrong while looking right. */
interface Faults {
  /** Looks at what is free, waits, then takes it. */
  oversells?: boolean;
  /** Splits a drop's units four ways by buyer and never moves one across. */
  strands?: boolean;
  /** Treats a claim sent again as a new claim. */
  retryTakesAgain?: boolean;
  /** Looks for the claimId, waits, then stores it. */
  racyDuplicates?: boolean;
  /** Counts what the buyer has, waits, then takes. */
  racyBuyerLimit?: boolean;
  /** Goes on counting a buyer's released units against their limit. */
  releasedStillCounts?: boolean;
  /** Holds never lapse. */
  neverExpires?: boolean;
  /** Accepts a quantity that is not a whole number. */
  acceptsFractions?: boolean;
  /** Serves availability from a copy this old. */
  availabilityCacheMs?: number;
  /** Loses everything when restarted. */
  forgetsOnRestart?: boolean;
  /** Keeps sales over a restart and loses holds. */
  forgetsHoldsOnRestart?: boolean;
  /** Keeps holds over a restart and starts their clocks again. */
  restartsHoldClocks?: boolean;
  /** Answers before saving: killed, it loses the last this-many claims it accepted. Their units are free again. */
  unsavedOnCrash?: number;
  /** Killed, it loses the last this-many claims and their units with them. */
  leaksOnCrash?: number;
  /** Killed, it keeps the last this-many claims and puts their units back on sale as well. */
  doublesOnCrash?: number;
  /** Does not come back after being killed. */
  staysDownAfterCrash?: boolean;
}

const tick = () => new Promise((r) => setTimeout(r, 3));

interface Claim {
  buyerId: string;
  quantity: number;
  status: "held" | "sold" | "released" | "expired";
  expiresAt: number;
  part: number;
  /** Its units are not counted against the stock: the fault of `doublesOnCrash`. */
  uncounted?: boolean;
}

interface Drop {
  stock: number;
  perBuyer: number;
  holdSeconds: number;
  claims: Map<string, Claim>;
  /** Claim keys in the order they were accepted: what a crash can take back. */
  journal: string[];
  /** Units that belong to no claim and are not on sale. */
  lost: number;
}

const PARTS = 4;
const partOf = (buyerId: string) => {
  let h = 0;
  for (let i = 0; i < buyerId.length; i++) h = (h * 31 + buyerId.charCodeAt(i)) >>> 0;
  return h % PARTS;
};

/** An in-process implementation of the task's API, correct unless told otherwise. */
class FakeDrops {
  private drops = new Map<string, Drop>();
  private cache = new Map<string, { at: number; body: unknown }>();
  private server?: Server;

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
    if (this.faults.forgetsOnRestart) this.drops.clear();
    for (const drop of this.drops.values()) {
      for (const [key, claim] of drop.claims) {
        if (claim.status !== "held") continue;
        if (this.faults.forgetsHoldsOnRestart) drop.claims.delete(key);
        if (this.faults.restartsHoldClocks) claim.expiresAt = Date.now() + drop.holdSeconds * 1000;
      }
    }
    return this.start();
  }

  /** Stops without finishing what is in flight, and starts again. */
  async crash(): Promise<string> {
    await this.stop();
    this.cache.clear();
    if (this.faults.staysDownAfterCrash) throw new Error("exited early (1)");
    const last = (n: number | undefined, drop: Drop) => (n ? drop.journal.slice(-n) : []);
    for (const drop of this.drops.values()) {
      for (const key of last(this.faults.unsavedOnCrash, drop)) drop.claims.delete(key);
      for (const key of last(this.faults.leaksOnCrash, drop)) {
        drop.lost += drop.claims.get(key)?.quantity ?? 0;
        drop.claims.delete(key);
      }
      for (const key of last(this.faults.doublesOnCrash, drop)) {
        const claim = drop.claims.get(key);
        if (claim) claim.uncounted = true;
      }
    }
    return this.start();
  }

  private sweep(drop: Drop): void {
    if (this.faults.neverExpires) return;
    const now = Date.now();
    for (const claim of drop.claims.values()) if (claim.status === "held" && claim.expiresAt <= now) claim.status = "expired";
  }

  private taken(drop: Drop, part?: number): number {
    let units = 0;
    for (const c of drop.claims.values()) {
      if ((c.status === "held" || c.status === "sold") && !c.uncounted && (part === undefined || c.part === part)) units += c.quantity;
    }
    return units;
  }

  private free(drop: Drop, part: number): number {
    if (!this.faults.strands) return drop.stock - drop.lost - this.taken(drop);
    const share = Math.floor(drop.stock / PARTS) + (part === 0 ? drop.stock % PARTS : 0);
    return share - this.taken(drop, part);
  }

  private buyerUnits(drop: Drop, buyerId: string): number {
    let units = 0;
    for (const c of drop.claims.values()) {
      if (c.buyerId !== buyerId) continue;
      if (c.status === "held" || c.status === "sold" || (this.faults.releasedStillCounts && c.status === "released")) units += c.quantity;
    }
    return units;
  }

  private async claim(drop: Drop, body: any): Promise<[number, unknown]> {
    const id = (v: unknown) => typeof v === "string" && v !== "" && v.length <= 128;
    const whole = this.faults.acceptsFractions ? typeof body?.quantity === "number" : Number.isInteger(body?.quantity);
    if (Array.isArray(body) || !id(body?.claimId) || !id(body?.buyerId) || !whole || body.quantity < 1) {
      return [400, { error: "invalid" }];
    }
    const { claimId, buyerId, quantity } = body as { claimId: string; buyerId: string; quantity: number };
    this.sweep(drop);
    const view = (c: Claim): [number, unknown] => [200, { claimId, status: c.status, quantity: c.quantity, expiresAt: c.expiresAt }];
    let key = claimId;
    if (this.faults.retryTakesAgain) {
      while (drop.claims.has(key)) key += "+";
    } else {
      const existing = drop.claims.get(claimId);
      if (existing) return view(existing);
      if (this.faults.racyDuplicates) await tick();
    }
    const had = this.buyerUnits(drop, buyerId);
    if (this.faults.racyBuyerLimit) {
      await tick();
      // Its duplicate check is sound: only the count of what the buyer has is stale.
      const arrived = drop.claims.get(claimId);
      if (arrived) return view(arrived);
    }
    if (had + quantity > drop.perBuyer) return [409, { error: "buyer_limit" }];
    const part = partOf(buyerId);
    const free = this.free(drop, part);
    if (this.faults.oversells) await tick();
    if (free < quantity) return [409, { error: "sold_out" }];
    const claim: Claim = { buyerId, quantity, status: "held", expiresAt: Date.now() + drop.holdSeconds * 1000, part };
    drop.claims.set(key, claim);
    drop.journal.push(key);
    return view(claim);
  }

  private settle(drop: Drop, claimId: string, action: "confirm" | "release"): [number, unknown] {
    this.sweep(drop);
    const claim = drop.claims.get(claimId);
    if (!claim) return [404, { error: "not_found" }];
    if (action === "confirm") {
      if (claim.status === "released" || claim.status === "expired") return [409, { error: claim.status }];
      claim.status = "sold";
      return [200, { claimId, status: "sold", quantity: claim.quantity }];
    }
    if (claim.status === "sold") return [409, { error: "sold" }];
    if (claim.status === "held") claim.status = "released";
    return [200, { claimId, status: claim.status }];
  }

  private availability(dropId: string, drop: Drop): unknown {
    const cached = this.cache.get(dropId);
    if (cached && Date.now() - cached.at < (this.faults.availabilityCacheMs ?? 0)) return cached.body;
    this.sweep(drop);
    let held = 0;
    let sold = 0;
    for (const c of drop.claims.values()) {
      if (c.status === "held") held += c.quantity;
      if (c.status === "sold") sold += c.quantity;
    }
    const body = { stock: drop.stock, held, sold, available: drop.stock - held - sold };
    this.cache.set(dropId, { at: Date.now(), body });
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
    const path = url.pathname.match(/^\/v1\/drops\/([^/]+)(?:\/claims(?:\/([^/]+)\/(confirm|release))?)?$/);
    if (!path) return json(404, { error: "not_found" });
    const dropId = decodeURIComponent(path[1]);
    const drop = this.drops.get(dropId);
    const isClaims = url.pathname.endsWith("/claims");

    if (req.method === "PUT" && !isClaims && !path[3]) {
      const int = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
      if (!int(body?.stock, 1, 10_000_000) || !int(body?.perBuyer, 1, 10) || !int(body?.holdSeconds, 1, 3600)) {
        return json(400, { error: "invalid" });
      }
      if (!drop) {
        this.drops.set(dropId, { ...body, claims: new Map(), journal: [], lost: 0 });
        return json(200, { created: true });
      }
      const same = drop.stock === body.stock && drop.perBuyer === body.perBuyer && drop.holdSeconds === body.holdSeconds;
      return same ? json(200, { created: false }) : json(409, { error: "exists" });
    }
    if (!drop) return json(404, { error: "not_found" });
    if (req.method === "GET" && !isClaims && !path[3]) return json(200, this.availability(dropId, drop));
    if (req.method === "POST" && isClaims) return json(...(await this.claim(drop, body)));
    if (req.method === "POST" && path[3]) {
      return json(...this.settle(drop, decodeURIComponent(path[2]), path[3] as "confirm" | "release"));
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
async function failing(
  faults: Faults,
): Promise<{ failed: string[]; all: CheckResult[]; phases: string[]; peaks: PeakWindow[]; detail: (id: string) => string }> {
  const app = new FakeDrops(faults);
  try {
    const first = context(await app.start());
    const graded = await flashSaleTask.grade(first);
    const after = await flashSaleTask.afterRestart!({ ...context(await app.restart()), crash: () => app.crash() }, graded.carry);
    const all = [...graded.checks, ...after];
    return {
      failed: all.filter((c) => !c.passed).map((c) => c.id),
      all,
      phases: first.meter.windows.map((w) => w.phaseId),
      peaks: first.meter.peaks,
      detail: (id) => all.find((c) => c.id === id)?.detail ?? "",
    };
  } finally {
    await app.stop();
  }
}

describe("flash-sale grader", { timeout: 60_000 }, () => {
  const real = { ...flashSaleWorkload };
  beforeAll(() => {
    // The same grader, on a workload small and quick enough to run many times.
    Object.assign(flashSaleWorkload, {
      claims: 200,
      refused: 80,
      soldOutStock: 10,
      confirms: 60,
      availabilityReads: 10,
      availabilityIntervalMs: 2,
      concurrency: 8,
      steadySeconds: 0.25,
      steadySpeedup: 20,
      peakSeconds: 0.2,
      sellouts: [
        [30, 36, 12],
        [5, 20, 20],
      ],
      released: 4,
      expiryHoldSeconds: 1,
      expiryStock: 8,
      expiryConfirmed: 3,
      visibleWithinMs: 250,
      pollMs: 25,
      crashStock: 100,
      crashBuyers: 130,
      crashAfterAcks: 30,
      crashConcurrency: 8,
    });
  });
  afterAll(() => {
    Object.assign(flashSaleWorkload, real);
  });

  it("passes a correct implementation on every check, meters the four phases and the steady traffic, and runs each peak at three shares", async () => {
    const { failed, all, phases, peaks } = await failing({});
    expect(failed).toEqual([]);
    expect(all).toHaveLength(22);
    expect(new Set(all.map((c) => c.id)).size).toBe(all.length);
    expect(phases).toEqual(["claim-held", "claim-refused", "confirm", "availability", STEADY_PHASE_ID]);
    expect(new Set(phases.slice(0, 4))).toEqual(new Set(spec.scale!.phases.map((p) => p.id)));
    expect(peaks.map((p) => p.peakId)).toEqual(["on-sale", "on-sale", "on-sale", "sold-out", "sold-out", "sold-out"]);
    expect(new Set(peaks.map((p) => p.peakId))).toEqual(new Set(spec.scale!.peaks!.map((p) => p.id)));
    // Recorded at the share the traffic reached, which is what was asked for when the app keeps up.
    for (const [i, want] of [0.01, 0.02, 0.04, 0.01, 0.02, 0.04].entries()) {
      expect(peaks[i].fraction).toBeGreaterThan(want * 0.6);
      expect(peaks[i].fraction).toBeLessThanOrEqual(want * 1.01);
    }
  });

  it("catches units promised twice when claims arrive together", async () => {
    const { failed, detail } = await failing({ oversells: true });
    expect(failed).toContain("conc-exact-sellout");
    expect(detail("conc-exact-sellout")).toMatch(/30 units, 36 buyers: 3[1-6] held/);
  });

  it("catches buyers turned away while units sit where they cannot reach them", async () => {
    const { failed, detail } = await failing({ strands: true });
    // A drop that sells out evenly can hide it. One whose last buyers are not its first cannot.
    expect(failed).toContain("conc-uneven-demand");
    expect(detail("conc-uneven-demand")).toMatch(/then 54 claims for 10, which is every unit left: 200 held x\d+, 409 sold_out x\d+/);
    // Nothing was oversold, so what a restart is asked about still holds.
    expect(failed).not.toContain("restart-claims-survive");
  });

  it("catches a retried claim that takes units again", async () => {
    const { failed } = await failing({ retryTakesAgain: true });
    expect(failed).toEqual(expect.arrayContaining(["fault-claim-retry-same-answer", "conc-duplicate-claims"]));
    expect(failed).not.toContain("conc-buyer-limit");
  });

  it("catches a duplicate check that only fails when the copies arrive together", async () => {
    const { failed } = await failing({ racyDuplicates: true });
    expect(failed).toEqual(["conc-duplicate-claims"]);
  });

  it("catches a buyer limit that only holds one claim at a time, and one that counts what was released", async () => {
    expect((await failing({ racyBuyerLimit: true })).failed).toEqual(["conc-buyer-limit"]);
    const released = await failing({ releasedStillCounts: true });
    expect(released.failed).toEqual(["conc-buyer-limit"]);
    expect(released.detail("conc-buyer-limit")).toContain("after one was confirmed and one released: next=409 buyer_limit");
  });

  it("catches holds that never lapse", async () => {
    const { failed, detail } = await failing({ neverExpires: true });
    expect(failed).toEqual(["fault-hold-expires"]);
    expect(detail("fault-hold-expires")).toContain("confirm after the hold lapsed: 200 sold");
  });

  it("catches an invalid claim that is accepted", async () => {
    const { failed, detail } = await failing({ acceptsFractions: true });
    expect(failed).toEqual(["func-claim-invalid"]);
    expect(detail("func-claim-invalid")).toContain("fractional quantity (200)");
  });

  it("catches availability that is stale for longer than the contract allows", async () => {
    const { failed } = await failing({ availabilityCacheMs: 60_000 });
    expect(failed).toEqual(expect.arrayContaining(["func-claim-confirm-release", "func-confirms-exact", "func-availability-exact"]));
    // What was claimed is right; only the reading of it is old.
    expect(failed).not.toContain("conc-buyer-limit");
  });

  it("catches a drop that does not survive a restart, and one that keeps its sales and loses its holds", async () => {
    const restart = ["restart-claims-survive", "restart-no-oversell", "restart-limits-and-claims"];
    expect((await failing({ forgetsOnRestart: true })).failed).toEqual(restart);
    expect((await failing({ forgetsHoldsOnRestart: true })).failed).toEqual(restart);
  });

  it("catches a hold whose time starts again when the app does", async () => {
    const { failed, detail } = await failing({ restartsHoldClocks: true });
    expect(failed).toEqual(["restart-claims-survive"]);
    expect(detail("restart-claims-survive")).toMatch(/held claims sent again: \d+ not/);
  });

  it("kills the app in the middle of a sale, and a correct implementation loses nothing", async () => {
    const { failed, detail } = await failing({});
    expect(failed).toEqual([]);
    // The kill really did land mid-sale: some acknowledged, and not every unit gone.
    const [, acknowledged] = detail("crash-holds-kept").match(/killed with (\d+) claims acknowledged/)!;
    expect(Number(acknowledged)).toBeGreaterThanOrEqual(30);
    expect(Number(acknowledged)).toBeLessThan(100);
    expect(detail("crash-stock-conserved")).toContain("130 buyers claimed a drop of 100: 100 hold a unit");
  });

  // More than the eight that can be in flight, so some of what is lost was certainly acknowledged.
  it("catches an app that answers before it saves: the buyer was told held, and is not holding", async () => {
    const { failed, detail } = await failing({ unsavedOnCrash: 15 });
    // The units are free again, so the drop still sells out exactly. What is
    // wrong is the buyer who was told they had one.
    expect(failed).toEqual(["crash-holds-kept"]);
    expect(detail("crash-holds-kept")).toContain("a claim held with a different expiresAt was lost and made again");
  });

  it("catches units that go missing in a kill", async () => {
    const { failed, detail } = await failing({ leaksOnCrash: 15 });
    expect(failed).toEqual(["crash-holds-kept", "crash-stock-conserved"]);
    expect(detail("crash-stock-conserved")).toMatch(/130 buyers claimed a drop of 100: 85 hold a unit/);
  });

  it("catches units promised twice after a kill", async () => {
    const { failed, detail } = await failing({ doublesOnCrash: 15 });
    expect(failed).toEqual(["crash-stock-conserved"]);
    expect(detail("crash-stock-conserved")).toMatch(/130 buyers claimed a drop of 100: 115 hold a unit/);
  });

  it("fails both crash checks, with the reason, when the app does not come back", async () => {
    const { failed, detail } = await failing({ staysDownAfterCrash: true });
    expect(failed).toEqual(["crash-holds-kept", "crash-stock-conserved"]);
    expect(detail("crash-stock-conserved")).toContain("did not come back after being killed");
  });
});

describe("flash-sale task", () => {
  it("names no primitive, binding or export for the agent to use", () => {
    expect(spec.requiredBindings).toEqual([]);
    expect(spec.requiredExports).toEqual([]);
    for (const word of ["Durable Object", "D1", "KV", "R2", "Queue", "Workflow", "SQLite", "shard", "alarm"]) {
      expect(spec.prompt, word).not.toContain(word);
      for (const rule of spec.contract!.rules ?? []) expect(rule, word).not.toContain(word);
    }
    expect(validateContract(spec.contract!)).toEqual([]);
  });

  it("states the peaks in the brief without saying what any one instance can take", () => {
    const brief = buildTaskBrief(spec);
    expect(renderTaskPrompt(spec)).toContain("## Peak traffic");
    for (const peak of spec.scale!.peaks!) expect(brief).toContain(peak.label);
    expect(brief).not.toMatch(/1,000 requests/);
    expect(brief).toContain("## Cost budget");
  });

  it("is graded on the peak it states", () => {
    expect(spec.scale!.peaks!.map((p) => p.id)).toEqual(["on-sale", "sold-out"]);
    expect(PEAK_CHECK_ID).toBe("peak-throughput");
  });

  it("has calibration solutions that are right in every answer and wrong for the peak, each the reference with one number changed", () => {
    const solutions = flashSaleTask.calibration!;
    expect(solutions.map((s) => s.id)).toEqual(["one-object", "ask-every-time", "read-through", "no-recall"]);
    expect(solutions.filter((s) => s.expect.failing?.includes(PEAK_CHECK_ID)).map((s) => s.id)).toEqual([
      "one-object",
      "ask-every-time",
      "read-through",
    ]);
    const reference = readFileSync(join(flashSaleTask.referenceDir, "src/tuning.ts"), "utf8").split("\n");
    for (const s of solutions) {
      expect(s.layers).toHaveLength(1);
      expect(existsSync(join(s.layers[0], "src/tuning.ts")), s.id).toBe(true);
      const lines = readFileSync(join(s.layers[0], "src/tuning.ts"), "utf8").split("\n");
      expect(lines.filter((line, i) => line !== reference[i]), s.id).toHaveLength(1);
    }
  });
});
