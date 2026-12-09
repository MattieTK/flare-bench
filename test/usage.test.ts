import { describe, expect, it } from "vitest";
import {
  DO_BILLED_GB,
  RATE_CARD,
  SECONDS_PER_MONTH,
  emptyCounters,
  estimateCostPer1MOps,
  isScan,
  priceMonthlyUsage,
  projectEfficiency,
  scoreCostRatio,
  type PhaseMeasurement,
  type ScaleProfile,
  type UsageCounters,
} from "@flare-bench/core";

const M = 1_000_000;

describe("rate card pricing", () => {
  it("reproduces the worked examples on Cloudflare's pricing pages", () => {
    // Workers: 100M requests at 7 ms CPU = $45.40 including the $5 plan.
    expect(
      priceMonthlyUsage(
        { "workers.requests": 100 * M, "workers.cpuMs": 700 * M },
        { includePlanFee: true },
      ).totalUsd,
    ).toBeCloseTo(45.4, 4);

    // Durable Objects: 100 objects that never hibernate = $412.50 of duration.
    expect(
      priceMonthlyUsage({
        "do.durationGbS": 100 * SECONDS_PER_MONTH * DO_BILLED_GB,
      }).totalUsd,
    ).toBeCloseTo(412.5, 4);

    // Queues: 1M messages a day, 3 operations each = $35.60.
    expect(
      priceMonthlyUsage({ "queues.operations": 30 * M * 3 }).totalUsd,
    ).toBeCloseTo(35.6, 4);

    // Workflows: 10 steps x 1M runs = $76.00 of steps.
    expect(
      priceMonthlyUsage({ "workflows.steps": 10 * M }).totalUsd,
    ).toBeCloseTo(76, 4);

    // D1: 1M requests each scanning a 100k-row table = $75 of rows read.
    expect(
      priceMonthlyUsage({ "d1.rowsRead": 100_000 * M }).totalUsd,
    ).toBeCloseTo(75, 4);

    // KV: 100M reads = $45.
    expect(priceMonthlyUsage({ "kv.reads": 100 * M }).totalUsd).toBeCloseTo(45, 4);
  });

  it("rounds billable usage up only where the product documents it", () => {
    // One DO request over the allowance bills a whole million.
    expect(priceMonthlyUsage({ "do.requests": M + 1 }).totalUsd).toBeCloseTo(0.15, 6);
    // Workers requests bill fractionally.
    expect(
      priceMonthlyUsage({ "workers.requests": 10 * M + 500_000 }).totalUsd,
    ).toBeCloseTo(0.15, 6);
    // R2 storage: 10.1 GB is 0.1 over the allowance, billed as 1 GB.
    expect(priceMonthlyUsage({ "r2.storageGbMonth": 10.1 }).totalUsd).toBeCloseTo(
      0.015,
      6,
    );
  });

  it("prices marginal cost without allowances or rounding", () => {
    const bill = priceMonthlyUsage(
      { "do.requests": 500_000, "kv.writes": 100_000 },
      { applyAllowances: false },
    );
    expect(bill.totalUsd).toBeCloseTo(0.075 + 0.5, 6);
    expect(bill.byProduct[0]).toEqual({ product: "KV", usd: 0.5 });
    expect(priceMonthlyUsage({ "do.requests": 500_000 }).totalUsd).toBe(0);
  });

  it("switches to a scheduled rate once it is in effect", () => {
    const usage = { "r2.storageGbMonth": 1010 };
    expect(priceMonthlyUsage(usage).totalUsd).toBeCloseTo(15, 4);
    expect(priceMonthlyUsage(usage, { asOf: "2027-01-01" }).totalUsd).toBeCloseTo(
      18.5,
      4,
    );
  });

  it("cites a source for every rate", () => {
    expect(new Set(RATE_CARD.map((r) => r.id)).size).toBe(RATE_CARD.length);
    for (const rate of RATE_CARD) {
      expect(rate.sourceUrl).toMatch(/^https:\/\/developers\.cloudflare\.com\//);
      expect(rate.unitSize).toBeGreaterThan(0);
    }
  });

  it("keeps the legacy per-op estimate on the corrected rates", () => {
    const est = estimateCostPer1MOps({ workloadOps: 100, workflowSteps: 100 }, 100);
    // 1 step per op = 1M steps per 1M ops = $8, not the $0.30 it used to charge.
    expect(est.breakdownUsd.workflows).toBeCloseTo(8, 4);
  });
});

const PROFILE: ScaleProfile = {
  description: "50M metered calls a month across 20k tenants",
  phases: [
    { id: "consume", label: "Metered call", opsPerMonth: 50 * M, hot: true },
    { id: "export", label: "Audit export", opsPerMonth: 20_000 },
  ],
  storageScale: 250_000,
};

function measure(
  phaseId: string,
  ops: number,
  counters: Partial<UsageCounters>,
): PhaseMeasurement {
  return { phaseId, ops, counters: { ...emptyCounters(), ...counters } };
}

describe("efficiency projection", () => {
  // Reference: one DO call per request, usage batched 50:1 into a queue, D1 written in bulk.
  const reference = [
    measure("consume", 200, {
      workerRequests: 204,
      workerCpuMs: 300,
      doRequests: 200,
      doActiveMs: 400,
      doRowsRead: 600,
      doRowsWritten: 800,
      queueMessages: 4,
      queueOperations: 12,
      d1Queries: 4,
      d1RowsRead: 4,
      d1RowsWritten: 400,
      doObjects: 40,
      doBusiestShare: 0.05,
    }),
    measure("export", 2, {
      workerRequests: 2,
      d1Queries: 2,
      d1RowsRead: 400,
      r2ClassA: 2,
      r2ClassB: 2,
    }),
  ];

  // Naive: writes D1 and KV synchronously per call, three DO round trips, a table scan.
  const naive = [
    measure("consume", 200, {
      workerRequests: 200,
      workerCpuMs: 400,
      doRequests: 600,
      doActiveMs: 900,
      doRowsRead: 600,
      doRowsWritten: 400,
      kvReads: 200,
      kvWrites: 200,
      d1Queries: 400,
      d1RowsRead: 40_000,
      d1RowsWritten: 600,
      d1ScanQueries: 200,
      doObjects: 40,
      doBusiestShare: 0.05,
    }),
    measure("export", 2, {
      workerRequests: 2,
      d1Queries: 2,
      d1RowsRead: 400,
      r2ClassA: 2,
      r2ClassB: 2,
    }),
  ];

  it("projects per-phase usage to the profile's scale and prices it", () => {
    const report = projectEfficiency(PROFILE, reference, {
      d1: 40_000,
      durableObjects: 80_000,
      kv: 0,
      r2: 8_000,
    });
    expect(report.unmeasuredPhases).toEqual([]);
    expect(report.findings).toEqual([]);

    const consume = report.phases.find((p) => p.phaseId === "consume")!;
    // per op: 1.02 worker req, 1 DO req, 4 DO rows written, 2 D1 rows written, 0.06 queue ops...
    const perMillion =
      1.02 * 0.3 +
      1.5 * 0.02 +
      1 * 0.15 +
      ((400 / 1000) * DO_BILLED_GB * 12.5) / 200 +
      3 * 0.001 +
      4 * 1 +
      0.06 * 0.4 +
      0.02 * 0.001 +
      2 * 1;
    expect(consume.usdPerMillionOps).toBeCloseTo(perMillion, 2);
    expect(consume.monthlyUsd).toBeCloseTo(perMillion * 50, 1);

    // Allowances make the invoiced bill smaller than the marginal one.
    expect(report.bill.totalUsd).toBeLessThan(report.marginalBill.totalUsd);
    const d1Storage = report.marginalBill.lines.find(
      (l) => l.dimension === "d1.storageGbMonth",
    )!;
    expect(d1Storage.quantity).toBeCloseTo((40_000 * 250_000) / 1024 ** 3, 6);
  });

  it("flags primitives used against their pricing model, with the dollars at stake", () => {
    const report = projectEfficiency(PROFILE, naive);
    const ids = report.findings.map((f) => f.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "kv-write-on-hot-path",
        "d1-table-scan",
        "chatty-durable-object-calls",
      ]),
    );
    const kv = report.findings.find((f) => f.id === "kv-write-on-hot-path")!;
    // 1 KV write per op x 50M = $250/month marginal.
    expect(kv.monthlyUsd).toBeCloseTo(250, 4);
    expect(kv.severity).toBe("high");
    // High severity sorts first.
    expect(report.findings[0].severity).toBe("high");
  });

  it("scores the naive design well below the reference under the same load", () => {
    const ref = projectEfficiency(PROFILE, reference).marginalBill.totalUsd;
    const bad = projectEfficiency(PROFILE, naive).marginalBill.totalUsd;
    expect(bad).toBeGreaterThan(ref * 1.5);
    expect(scoreCostRatio(ref, ref)).toBe(100);
    expect(scoreCostRatio(bad, ref)).toBeLessThan(85);
  });

  it("charges a full month of duration for sockets that cannot hibernate", () => {
    const realtime: ScaleProfile = {
      description: "10k concurrent editors, 20 per document",
      phases: [{ id: "edit", label: "Edit", opsPerMonth: 100 * M, hot: true }],
      connections: { concurrent: 10_000, perObject: 20 },
    };
    const base = { doWsMessages: 300, doActiveMs: 300, workerRequests: 0 };
    const hibernating = projectEfficiency(realtime, [
      measure("edit", 300, { ...base, wsHibernatable: 6 }),
    ]);
    const pinned = projectEfficiency(realtime, [
      measure("edit", 300, { ...base, wsStandard: 6 }),
    ]);
    expect(hibernating.findings).toEqual([]);
    expect(pinned.findings[0].id).toBe("websocket-without-hibernation");
    // 500 objects pinned all month at 128 MB.
    const pinnedUsd = (500 * SECONDS_PER_MONTH * DO_BILLED_GB * 12.5) / M;
    expect(pinned.findings[0].monthlyUsd).toBeCloseTo(pinnedUsd, 2);
    expect(
      pinned.marginalBill.totalUsd - hibernating.marginalBill.totalUsd,
    ).toBeCloseTo(pinnedUsd, 2);
    // Incoming messages bill as requests at 20:1.
    expect(
      hibernating.marginalBill.lines.find((l) => l.dimension === "do.requests")!
        .quantity,
    ).toBeCloseTo((100 * M) / 20, 0);
  });

  it("flags a single Durable Object carrying a high-rate hot path", () => {
    const report = projectEfficiency(
      {
        description: "2B events a month",
        phases: [{ id: "ingest", label: "Ingest", opsPerMonth: 2000 * M, hot: true }],
      },
      [
        measure("ingest", 100, {
          workerRequests: 100,
          doRequests: 100,
          doObjects: 1,
          doBusiestShare: 1,
        }),
      ],
    );
    expect(report.findings.map((f) => f.id)).toContain(
      "single-durable-object-hotspot",
    );
  });

  it("reports phases the workload did not measure instead of pricing them as free", () => {
    const report = projectEfficiency(PROFILE, [reference[0]]);
    expect(report.unmeasuredPhases).toEqual(["export"]);
    expect(report.phases.map((p) => p.phaseId)).toEqual(["consume"]);
  });

  it("classifies scans and scores cost ratios on a smooth curve", () => {
    expect(isScan(49, 0)).toBe(false);
    expect(isScan(5000, 1)).toBe(true);
    expect(isScan(5000, 500)).toBe(false);
    expect(scoreCostRatio(1.05, 1)).toBe(100);
    expect(scoreCostRatio(3, 1)).toBeCloseTo(51.3, 1);
    expect(scoreCostRatio(10, 1)).toBeCloseTo(18.3, 1);
    expect(scoreCostRatio(30, 1)).toBeLessThan(7);
    expect(scoreCostRatio(30, 1)).toBeGreaterThan(scoreCostRatio(60, 1));
    expect(scoreCostRatio(5, 0)).toBe(0);
    expect(scoreCostRatio(0, 0)).toBe(100);
  });
});
